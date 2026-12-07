import os from 'node:os'
import dns from 'node:dns/promises'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import semver from 'semver'
import { CONTEXT_VARIABLE, contextOf } from './application-commands.js'

const require = createRequire(import.meta.url)

// Simple replacement for ensureLoggableError
function ensureLoggableError (err) {
  if (!err) return err
  if (typeof err === 'string') return new Error(err)
  if (err instanceof Error) return err
  return new Error(String(err))
}

async function restartRuntime (runtime) {
  runtime.logger.info('Received SIGUSR2, restarting all services ...')

  try {
    await runtime.restart()
  } catch (err) {
    runtime.logger.error(
      { err: ensureLoggableError(err) },
      'Failed to restart services.'
    )
  }
}

class Watt {
  #env
  #logger
  #require
  #appDir
  #applicationName
  #instanceId
  #instanceConfig
  #registrationRefusal
  #startedContext
  #originalConfig
  #config
  #sharedContext

  constructor (app) {
    this.#env = app.env
    this.#logger = app.log
    this.#appDir = app.env.PLT_APP_DIR
    this.#applicationName = app.applicationName || app.env.PLT_APP_NAME
    this.#require = createRequire(join(this.#appDir, 'package.json'))
    this.#instanceId = app.instanceId
    this.runtime = null
    this.#sharedContext = {}
    this.#instanceConfig = app.instanceConfig
    // What ICC told when it refused the registration, see refusedContext()
    this.#registrationRefusal = app.registrationRefusal ?? null
    // The context the applications started with, as JSON, see #configureContext()
    this.#startedContext = null
  }

  async spawn () {
    try {
      this.runtime = await this.#createRuntime()
      this.#logger.info('Starting runtime -WATT')
      await this.runtime.start()
      await this.#applySchedulerMode(this.runtime)
      await this.updateSharedContext(this.#sharedContext)
      this.#logger.info('Runtime started')
    } catch (err) {
      this.#logger.error(
        { err: ensureLoggableError(err) },
        'Failed to start runtime'
      )
      throw err
    }
  }

  async close () {
    if (this.runtime) {
      const runtime = this.runtime
      this.runtime = null

      this.#logger.info('Closing runtime')
      await runtime.close()
      this.#logger.info('Runtime closed')
    }
  }

  async applyIccConfigUpdates (config) {
    this.#logger.info({ config }, 'Applying ICC config updates')

    if (this.#instanceConfig) {
      this.#instanceConfig.config = config
    }

    if (config.httpCacheConfig) {
      try {
        const undiciConfig = await this.#getUndiciConfig()
        await this.runtime.updateUndiciInterceptors?.(undiciConfig)
      } catch (err) {
        this.#logger.error({ err }, 'Failed to update undici interceptors')
      }
    }
  }

  async updateInstanceConfig (instanceConfig) {
    this.#logger.info({ applicationId: instanceConfig?.applicationId }, 'Updating instance config after ICC recovery')

    const previousConfig = this.#instanceConfig
    this.#instanceConfig = instanceConfig

    // The applications read the context when they start: a pod which started without ICC, or with the context of a
    // refusal, runs with what it started with until it restarts
    const context = contextOf(instanceConfig)

    if (context && JSON.stringify(context) !== this.#startedContext) {
      this.#logger.warn({ context, started: this.#startedContext === null ? null : JSON.parse(this.#startedContext) }, 'The context of the deployment ICC gives differs from the one the applications of this pod started with: restart the pod to apply it.')
    }

    // If we didn't have a config before and now we do, apply runtime updates
    if (!previousConfig && instanceConfig && this.runtime) {
      // Update undici interceptors
      try {
        const undiciConfig = this.#getUndiciConfig()
        await this.runtime.updateUndiciInterceptors?.(undiciConfig)
        this.#logger.info('Updated undici interceptors after ICC recovery')
      } catch (err) {
        this.#logger.error({ err }, 'Failed to update undici interceptors after ICC recovery')
      }

      // Update metrics config if runtime supports it
      if (typeof this.runtime.updateMetricsConfig === 'function') {
        try {
          // Get current metrics config set by #configureRuntime
          const runtimeConfig = this.runtime.getRuntimeConfig(true)
          const currentMetrics = runtimeConfig.metrics || {}

          // Merge with ICC updates
          const updatedMetrics = {
            ...currentMetrics,
            labels: {
              ...currentMetrics.labels,
              applicationId: instanceConfig.applicationId,
              ...(instanceConfig.deploymentVersion ? { deploymentVersion: instanceConfig.deploymentVersion } : {})
            },
            applicationLabel: instanceConfig.applicationMetricsLabel ?? currentMetrics.applicationLabel
          }

          await this.runtime.updateMetricsConfig(updatedMetrics)
          this.#logger.info('Updated metrics config after ICC recovery')
        } catch (err) {
          this.#logger.error({ err }, 'Failed to update metrics config after ICC recovery')
        }
      }
    }
  }

  async updateSharedContext (context) {
    this.#sharedContext = context
    await this.runtime?.updateSharedContext?.({ context })
  }

  getRuntimeVersion () {
    const { version } = this.#require('@platformatic/runtime/package.json')
    return version
  }

  runtimeSupportsNewHealthMetrics () {
    const runtimeVersion = this.getRuntimeVersion()
    return semver.gte(runtimeVersion, '3.18.0')
  }

  async #createRuntime () {
    this.#logger.info('Creating runtime')
    const { create, transform } = this.#require('@platformatic/runtime')

    this.#logger.info('Creating runtime')

    const runtime = await create(this.#appDir, null, {
      isProduction: true,
      transform: async (config, schema, options) => {
        // Forward schema and options: the runtime's transform reads isProduction
        // from options, and defaults watch to !isProduction when it is missing.
        config = await transform(config, schema, options)

        this.#config = config
        this.#originalConfig = structuredClone(config)

        this.#logger.info('Patching runtime config')

        this.#patchRuntimeConfig(config)
        return config
      }
    })

    /* c8 ignore next 3 */
    const restartListener = restartRuntime.bind(null, runtime)
    process.on('SIGUSR2', restartListener)
    runtime.on('closed', () => {
      process.removeListener('SIGUSR2', restartListener)
    })

    await this.#configureServices(runtime)

    try {
      await runtime.init()
      await this.#applySchedulerMode(runtime)
    } catch (e) {
      await runtime.close()
      throw e
    }

    return runtime
  }

  #patchRuntimeConfig (config) {
    this.#configureRuntime(config)
    this.#configureTelemetry(config)
    this.#configureHttpCaching(config)
    this.#configureHealth(config)
    this.#configureScheduler(config)
    this.#configureContext(config)
  }

  // What ICC told about the deployment, with the configuration of the instance or with its refusal of the
  // registration, is given to every application when it starts, as JSON in an environment variable, see
  // lib/application-commands.js: the runtime sets the variables of its configuration in each application, then
  // those of the configuration of the application, which win. So it is set in both: what ICC tells is not for an
  // application to change with a variable of its own, i.e. a version ICC stages must start staged. An ICC which
  // tells nothing leaves the environment alone, with whatever the applications set.
  #configureContext (config) {
    const context = contextOf(this.#instanceConfig) ?? contextOf(this.#registrationRefusal)

    this.#startedContext = context === null ? null : JSON.stringify(context)

    if (context !== null) {
      config.env = { ...config.env, [CONTEXT_VARIABLE]: this.#startedContext }

      for (const application of config.applications ?? []) {
        application.env = { ...application.env, [CONTEXT_VARIABLE]: this.#startedContext }
      }
    }
  }

  #configureRuntime (config) {
    const { https, ...serverConfig } = config.server ?? {}
    config.server = {
      ...serverConfig,
      hostname: this.#env.PLT_APP_HOSTNAME || serverConfig.hostname,
      port: this.#env.PLT_APP_PORT || serverConfig.port
    }

    const labels = {
      serviceId: 'main',
      instanceId: this.#instanceId
    }

    const applicationId = this.#instanceConfig?.applicationId
    if (applicationId) {
      labels.applicationId = applicationId
    }
    const deploymentVersion = this.#instanceConfig?.deploymentVersion
    if (deploymentVersion) {
      labels.deploymentVersion = deploymentVersion
    }

    config.hotReload = false
    config.restartOnError = 1000

    config.metrics = {
      ...config.metrics,
      server: 'hide',
      defaultMetrics: {
        enabled: true
      },
      hostname: this.#env.PLT_APP_HOSTNAME || '0.0.0.0',
      port: this.#env.PLT_METRICS_PORT || 9090,
      labels,
      applicationLabel: this.#instanceConfig?.applicationMetricsLabel ?? 'serviceId',
      httpCustomLabels: [
        { name: 'callerTelemetryId', header: 'x-plt-telemetry-id', default: '' }
      ]
    }

    // Always load the pprof capture preload: PLT_DISABLE_FLAMEGRAPHS only
    // controls whether profiling starts at boot, and ICC can activate it at
    // runtime on this pod with the start-profiling command. The preload is
    // passive until startProfiling is invoked.
    // The module is resolved from watt-extra's own dependencies. If it is
    // missing anyway (e.g. a stripped install), the pod boots without it:
    // profiling is unavailable and the workers are reported as unsupported.
    let pprofPath = null
    try {
      pprofPath = require.resolve('@platformatic/wattpm-pprof-capture')
    } catch {
      this.#logger.warn(
        '@platformatic/wattpm-pprof-capture is not available, profiling is disabled on this pod'
      )
    }

    if (pprofPath !== null) {
      if (config.preload === undefined) {
        config.preload = []
      }
      config.preload.push(pprofPath)
    }

    this.#configureUndici(config)
    config.managementApi = true
  }

  #getUndiciConfig () {
    const config = this.#config

    const undiciConfig = structuredClone(this.#originalConfig.undici ?? {})

    if (undiciConfig.interceptors === undefined) {
      undiciConfig.interceptors = []
    }

    const enableSlicerInterceptor =
      this.#instanceConfig?.enableSlicerInterceptor ?? false
    if (enableSlicerInterceptor) {
      const slicerInterceptorConfig = this.#getSlicerInterceptorConfig(config)
      if (slicerInterceptorConfig) {
        undiciConfig.interceptors.push(slicerInterceptorConfig)
      }
    }

    const enableTrafficInterceptor =
      this.#instanceConfig?.enableTrafficInterceptor ?? false
    if (enableTrafficInterceptor) {
      const trafficInterceptorConfig =
        this.#getTrafficInterceptorConfig()
      if (trafficInterceptorConfig) {
        undiciConfig.interceptors.push(trafficInterceptorConfig)
      }
    }

    return undiciConfig
  }

  #configureUndici (config) {
    config.undici = this.#getUndiciConfig(config)
  }

  #getTrafficInterceptorConfig () {
    if (!this.#instanceConfig?.iccServices?.trafficInspector?.url) {
      return
    }
    const { origin: trafficInspectorOrigin, pathname: trafficInspectorPath } = new URL(
      this.#instanceConfig.iccServices.trafficInspector.url
    )
    return {
      module: require.resolve(
        'undici-traffic-interceptor'
      ),
      options: {
        labels: {
          applicationId: this.#instanceConfig.applicationId
        },
        bloomFilter: {
          size: 100000,
          errorRate: 0.01
        },
        maxResponseSize: 5 * 1024 * 1024, // 5MB
        trafficInspectorOptions: {
          url: trafficInspectorOrigin,
          pathSendBody: join(trafficInspectorPath, '/requests'),
          pathSendMeta: join(trafficInspectorPath, '/requests/hash')
        },
        matchingDomains: [this.#env.PLT_APP_INTERNAL_SUB_DOMAIN]
      }
    }
  }

  #getSlicerInterceptorConfig (config) {
    // We need to initialize the slicer interceptor even if there is no cache config
    // to be able to update the onfiguration at runtime
    const defaultCacheConfig = {
      rules: [
        {
          routeToMatch: 'http://plt.slicer.default/',
          headers: {}
        }
      ]
    }

    // This is the cache config from ICC
    const httpCacheConfig =
      this.#instanceConfig?.config?.httpCacheConfig ?? defaultCacheConfig
    let autoGeneratedConfig = null
    if (httpCacheConfig) {
      try {
        autoGeneratedConfig = httpCacheConfig
      } catch (e) {
        this.#logger.error(
          { err: ensureLoggableError(e) },
          'Failed to parse auto generated cache config'
        )
      }
    }

    let userConfig = null
    // This is the user config from the environment variable
    if (this.#env.PLT_CACHE_CONFIG) {
      try {
        userConfig = JSON.parse(this.#env.PLT_CACHE_CONFIG)
      } catch (e) {
        this.#logger.error(
          { err: ensureLoggableError(e) },
          'Failed to parse user cache config'
        )
      }
    }

    if (!userConfig && !autoGeneratedConfig) return null

    let cacheConfig = userConfig ?? autoGeneratedConfig
    if (autoGeneratedConfig && userConfig) {
      cacheConfig = this.#mergeCacheConfigs(autoGeneratedConfig, userConfig)
    }

    const cacheTagsHeader = this.#getCacheTagsHeader(config)

    for (const rule of cacheConfig.rules ?? []) {
      if (rule.cacheTags) {
        if (!rule.headers) {
          rule.headers = {}
        }
        rule.headers[cacheTagsHeader] = rule.cacheTags
        delete rule.cacheTags
      }
    }

    return {
      module: require.resolve('undici-slicer-interceptor'),
      options: cacheConfig
    }
  }

  #mergeCacheConfigs (autoGeneratedConfig, userConfig) {
    const mergedConfig = { ...userConfig }

    for (const rule of autoGeneratedConfig.rules ?? []) {
      const ruleIndex = mergedConfig.rules.findIndex(
        (r) => r.routeToMatch === rule.routeToMatch
      )

      if (ruleIndex === -1) {
        mergedConfig.rules.push(rule)
      }
    }

    return mergedConfig
  }

  #configureTelemetry (config) {
    const enableOpenTelemetry =
      !!this.#instanceConfig?.enableOpenTelemetry &&
      !!this.#instanceConfig?.iccServices?.riskEngine?.url

    const iccExporter = {
      type: 'otlp',
      options: {
        url: this.#instanceConfig?.iccServices?.riskEngine?.url + '/v1/traces',
        headers: {
          'x-platformatic-application-id': this.#instanceConfig?.applicationId
        },
        keepAlive: true,
        httpAgentOptions: {
          rejectUnauthorized: false
        }
      }
    }

    const defaultSkip = [
      { method: 'GET', path: '/documentation' },
      { method: 'GET', path: '/documentation/json' }
    ]

    // If user has no telemetry config, create default
    if (!config.telemetry) {
      config.telemetry = {
        enabled: enableOpenTelemetry,
        applicationName: `${this.#applicationName}`,
        skip: defaultSkip,
        exporter: iccExporter
      }
      return
    }

    // Merge with existing telemetry config
    // Always set applicationName for taxonomy diagrams (overrides user's value)
    config.telemetry.applicationName = `${this.#applicationName}`

    // If ICC telemetry is enabled, add ICC exporter to user's exporters
    if (enableOpenTelemetry) {
      const userExporter = config.telemetry.exporter
      if (!userExporter) {
        // No user exporter, just use ICC
        config.telemetry.exporter = iccExporter
      } else if (Array.isArray(userExporter)) {
        // User has array of exporters, add ICC to the list
        config.telemetry.exporter = [...userExporter, iccExporter]
      } else {
        // User has single exporter, convert to array with both
        config.telemetry.exporter = [userExporter, iccExporter]
      }
    }

    // Merge skip patterns
    if (config.telemetry.skip) {
      config.telemetry.skip = [...config.telemetry.skip, ...defaultSkip]
    } else {
      config.telemetry.skip = defaultSkip
    }
  }

  #configureHttpCaching (config) {
    const cacheTagsHeader = this.#getCacheTagsHeader(config)
    const httpCache = this.#instanceConfig?.httpCache?.clientOpts

    if (!httpCache?.host) {
      this.#logger.warn(
        'Missing required environment variables for Redis cache, not setting up HTTP cache'
      )
      return
    }

    config.httpCache = {
      ...config.httpCache,
      cacheTagsHeader,
      store: require.resolve('undici-cache-redis'),
      clientOpts: httpCache
    }
  }

  #configureHealth (config) {
    if (this.runtimeSupportsNewHealthMetrics()) {
      // New behavior: just force enabled to true, inherit everything else from app config
      config.health = {
        ...config.health,
        enabled: true
      }
    } else {
      config.health = {
        ...config.health,
        enabled: true,
        interval: 1000,
        maxUnhealthyChecks: 30
      }
    }
  }

  getHealthConfig () {
    return this.#config?.health
  }

  #configureScheduler (config) {
    const { Runtime } = this.#require('@platformatic/runtime')
    if (typeof Runtime?.prototype?.pauseSchedulerJob === 'function') {
      this.#logger.debug?.('Runtime scheduler controls available, preserving scheduler configuration')
      return
    }

    if (!this.#env.PLT_ICC_URL) {
      return
    }

    this.#logger.debug?.('Runtime scheduler controls unavailable, disabling configured jobs for ICC compatibility')
    if (config.scheduler) {
      config.scheduler = config.scheduler.map((scheduler) => ({
        ...scheduler,
        enabled: false
      }))
    }
  }

  getOriginalSchedulerConfig () {
    return this.#originalConfig?.scheduler ?? []
  }

  async applySchedulerMode () {
    await this.#applySchedulerMode(this.runtime)
  }

  async #applySchedulerMode (runtime) {
    if (typeof runtime?.getScheduler !== 'function' ||
        typeof runtime.pauseSchedulerJob !== 'function' ||
        typeof runtime.resumeSchedulerJob !== 'function') {
      return
    }

    if (!this.#env.PLT_ICC_URL) {
      return
    }

    const jobs = await runtime.getScheduler()

    const activeJobs = jobs.filter(job => !job.paused)
    const results = await Promise.allSettled(
      activeJobs.map(job => runtime.pauseSchedulerJob(job.name))
    )

    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        this.#logger.warn(
          { err: ensureLoggableError(result.reason), job: activeJobs[index].name },
          'Failed to pause runtime scheduler job for ICC coordination'
        )
      }
    }

    this.#logger.info({ jobs: jobs.map(job => job.name) }, 'Runtime scheduler jobs paused for ICC coordination')
  }

  async #configureServices (runtime) {
    if (typeof runtime.setApplicationConfigPatch !== 'function') {
      return
    }

    const config = runtime.getRuntimeConfig(true)

    for (const app of config.applications ?? []) {
      // Older runtimes report the bare capability name, current ones the
      // package name (@platformatic/foundation prefixes it): accept both, or
      // the Next cache adapter and the other Next patches are never applied.
      if (app.type === 'next' || app.type === '@platformatic/next') {
        await this.#configureNextService(runtime, app)
      } else if (
        [
          '@platformatic/service',
          '@platformatic/composer',
          '@platformatic/db'
        ].includes(app.type)
      ) {
        await this.#configurePlatformaticServices(runtime, app)
      } else if (app.type === '@platformatic/regina') {
        await this.#configureReginaService(runtime, app)
      }
    }
  }

  async #configureNextService (runtime, service) {
    let nextPackage
    let nextSchema

    try {
      nextPackage = createRequire(
        resolve(service.path, 'index.js')
      ).resolve('@platformatic/next')
      nextSchema = JSON.parse(
        await readFile(resolve(nextPackage, '../schema.json'), 'utf8')
      )
    } catch (e) {
      this.#logger.error(
        { err: ensureLoggableError(e) },
        `Failed to load @platformatic/next schema for service ${service.id}`
      )
      throw e
    }

    const patches = []

    if ('cache' in nextSchema.properties) {
      const httpCache = this.#instanceConfig?.httpCache?.clientOpts || {}
      const { keyPrefix, host, port, username, password } = httpCache

      if (!keyPrefix || !host || !port) {
        this.#logger.warn(
          'Missing required environment variables for Redis cache, not setting up HTTP next cache'
        )
      } else {
        // Merging only sets the connection, keeping the cache options of the application.
        // Older versions don't support the operation, so the cache options are replaced.
        const op = await this.#supportsMergePatches(nextPackage) ? 'merge' : 'add'

        patches.push({
          op,
          path: '/cache',
          value: {
            adapter: 'valkey',
            url: `valkey://${username}:${password}@${host}:${port}`,
            prefix: keyPrefix,
            maxTTL: 604800 // 86400 * 7
          }
        })
      }
    }

    // Add trailingSlash true to Next entrypoints that support it
    // This is technically useless as Next.js will manage it at build time, but we keep it
    // in case in the future they compare build and production next.config.js
    if (
      service.entrypoint &&
      nextSchema.properties.next?.properties.trailingSlash?.type === 'boolean'
    ) {
      patches.push({ op: 'add', path: '/next/trailingSlash', value: true })
    }

    if (patches.length) {
      this.#patchService(runtime, service.id, patches)
    }
  }

  // The patches are applied by the @platformatic/foundation used by the application
  async #supportsMergePatches (nextPackage) {
    try {
      const basicPackage = createRequire(nextPackage).resolve('@platformatic/basic')
      const foundationPackage = createRequire(basicPackage).resolve('@platformatic/foundation')
      const { applyConfigPatch } = await import(pathToFileURL(foundationPackage))

      return typeof applyConfigPatch === 'function'
    } catch (e) {
      this.#logger.warn(
        { err: ensureLoggableError(e) },
        'Failed to detect the support of merge patches, replacing the Next.js cache options'
      )
      return false
    }
  }

  async #configurePlatformaticServices (runtime, app) {
    if (app.entrypoint) {
      const config = app
      const patches = [{ op: 'add', path: '/server/trustProxy', value: true }]

      if (!config.server) {
        patches.unshift({ op: 'add', path: '/server', value: {} })
      }

      patches.push({ op: 'remove', path: '/server/https' })

      this.#patchService(runtime, app.id, patches)
    }
  }

  async #configureReginaService (runtime, app) {
    const privateIp = await this.#getPrivateIp()
    const port = this.#getRuntimePort()
    const address = `http://${privateIp}:${port}`

    this.#patchService(runtime, app.id, [
      { op: 'add', path: '/regina/memberAddress', value: address }
    ])
  }

  async #getPrivateIp () {
    const { address } = await dns.lookup(os.hostname())
    return address
  }

  #getRuntimePort () {
    const runtimeConfg = this.#config
    return this.#env.PLT_APP_PORT || runtimeConfg.server.port
  }

  async #patchService (runtime, id, patches) {
    this.#logger.info({ patches }, `Applying patches to service ${id} ...`)
    runtime.setApplicationConfigPatch(id, patches)
  }

  #getCacheTagsHeader (config) {
    const customCacheTagsHeader = config.httpCache?.cacheTagsHeader
    const defaultCacheTagsHeader = this.#env.PLT_DEFAULT_CACHE_TAGS_HEADER
    return customCacheTagsHeader ?? defaultCacheTagsHeader
  }
}

export default Watt

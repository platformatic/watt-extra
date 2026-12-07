import { randomUUID } from 'node:crypto'
import { request } from 'undici'
import semver from 'semver'
import { parseMemorySize } from '@platformatic/foundation'
import { getRequestCountsMetric } from './metrics.js'

// Every worker reports its ELU and its heap. An application, or its capability, can send signals of its own with the
// health signals of Watt: a type, a number, and optionally the threshold above which it needs more instances. They are
// all forwarded to ICC as they are, under their type: which ones the scaler decides on is for ICC to say, and it
// ignores the ones it does not know. The two below are the ones of Watt, which an application cannot replace.
const kReservedSignals = ['elu', 'heap']

class HealthSignalsCache {
  #signalsByService = {}
  #maxSize = 500

  addServiceSignals (serviceId, signals) {
    for (const signal of signals) {
      this.addServiceSignal(serviceId, signal.type, signal)
    }
  }

  addServiceSignal (serviceId, signalType, signal) {
    const { workerId, value, timestamp } = signal
    this.#signalsByService[serviceId] ??= {}
    this.#signalsByService[serviceId][signalType] ??= {}
    this.#signalsByService[serviceId][signalType][workerId] ??= []

    const values = this.#signalsByService[serviceId][signalType][workerId]
    values.push([timestamp, value])

    if (values.length > this.#maxSize) {
      values.splice(0, values.length - this.#maxSize)
    }
  }

  getAllSignals () {
    const signalsByService = this.#signalsByService
    this.#signalsByService = {}
    return signalsByService
  }
}

// The requests of each worker since the previous read, from counts that grow since the worker started.
// The previous counts are by thread: a restarted worker, even with the same id, counts from zero.
// Returns the counts to pass to the next read.
function getRequestsDelta (requestCounts, workers, previousRequestCountByThread) {
  // A worker that did not answer this read keeps its previous count
  const requestCountByThread = new Map()
  for (const { thread } of Object.values(workers)) {
    const previousRequestCount = previousRequestCountByThread.get(thread)
    if (previousRequestCount !== undefined) {
      requestCountByThread.set(thread, previousRequestCount)
    }
  }

  const workerRequests = []
  for (const { serviceId, workerId, requests } of requestCounts) {
    // A worker that started during the read is counted at the next one
    const worker = workers[`${serviceId}:${workerId}`]
    if (!worker) continue

    const previousRequestCount = requestCountByThread.get(worker.thread) ?? 0
    requestCountByThread.set(worker.thread, requests)

    workerRequests.push({ serviceId, workerId, requests: requests - previousRequestCount })
  }

  return { workerRequests, requestCountByThread }
}

async function healthSignals (app, _opts) {
  app.getRuntimeId = () => {
    if (!app.runtimeId) {
      app.runtimeId = randomUUID()
    }
    return app.runtimeId
  }

  const signalsCache = new HealthSignalsCache()
  const heapTotalByService = {}
  // The thresholds the applications gave with their own signals, by service and signal
  const applicationThresholds = {}

  // Store listener reference for cleanup
  let healthMetricsListener = null
  let requestCountsListener = null

  let previousRequestCountByThread = new Map()
  let requestCountsFrom = null
  let isRequestCountsUnsupported = false

  // Store thresholds for use in sendHealthSignals
  let eluThreshold = null
  let heapThresholdMb = null

  async function setupHealthSignals () {
    const scalerAlgorithmVersion = app.instanceConfig?.scaler?.version ?? 'v1'
    if (scalerAlgorithmVersion !== 'v2') {
      app.log.info({ scalerVersion: scalerAlgorithmVersion }, 'Skipping v2 health signals setup, scaler version is not v2')
      return
    }
    app.log.info('Setting up v2 scaler health signals')

    const runtimeVersion = app.watt.getRuntimeVersion()
    if (semver.lt(runtimeVersion, '1.4.0')) {
      app.log.warn(
        `Watt version "${runtimeVersion}" does not support health signals for the Signal Scaler Algorithm.` +
          'Please update your watt-extra to version 1.4.0 or higher.'
      )
      return
    }

    // Skip alerts setup if ICC is not configured
    if (!app.env.PLT_ICC_URL) {
      app.log.info('PLT_ICC_URL not set, skipping alerts setup')
      return
    }

    const scalerUrl = app.instanceConfig?.iccServices?.scaler?.url
    if (!scalerUrl) {
      app.log.warn(
        'No scaler URL found in ICC services, health alerts disabled'
      )
      return
    }

    const runtime = app.watt.runtime
    const batchShortTimeout = app.env.PLT_HEALTH_SIGNALS_SHORT_BATCH_TIMEOUT
    const batchLongTimeout = app.env.PLT_HEALTH_SIGNALS_LONG_BATCH_TIMEOUT

    eluThreshold = app.env.PLT_ELU_HEALTH_SIGNAL_THRESHOLD

    let eluBatchThreshold = app.env.PLT_HEALTH_SIGNALS_ELU_BATCH_THRESHOLD
    if (eluBatchThreshold > eluThreshold) {
      eluBatchThreshold = eluThreshold
    }

    let heapThreshold = app.env.PLT_HEAP_HEALTH_SIGNAL_THRESHOLD
    if (typeof heapThreshold === 'string') {
      heapThreshold = parseMemorySize(heapThreshold)
    }

    let heapBatchThreshold = app.env.PLT_HEALTH_SIGNALS_HEAP_BATCH_THRESHOLD
    if (typeof heapBatchThreshold === 'string') {
      heapBatchThreshold = parseMemorySize(heapBatchThreshold)
    }

    heapThresholdMb = Math.round(heapThreshold / 1024 / 1024)

    let heapBatchThresholdMb = Math.round(heapBatchThreshold / 1024 / 1024)
    if (heapBatchThresholdMb > heapThresholdMb) {
      heapBatchThresholdMb = heapThresholdMb
    }

    let batchHasHighValue = false
    let batchStartedAt = null

    setInterval(() => {
      if (batchStartedAt === null) return

      const now = Date.now()
      const batchTimeout = batchHasHighValue
        ? batchShortTimeout
        : batchLongTimeout

      if (now - batchStartedAt >= batchTimeout) {
        batchHasHighValue = false

        const signals = signalsCache.getAllSignals()

        sendHealthSignals(signals, batchStartedAt).catch(err => {
          app.log.error({ err }, 'Failed to send health signals to scaler')
        })

        batchStartedAt = Date.now()
      }
    }, 1000).unref()

    // Remove old listener if it exists (for ICC recovery scenario)
    if (healthMetricsListener) {
      runtime.removeListener('application:worker:health:metrics', healthMetricsListener)
    }

    healthMetricsListener = async (healthInfo) => {
      if (!healthInfo) {
        app.log.error('No health metrics info received')
      }

      const {
        id: workerId,
        application: serviceId,
        currentHealth,
        healthSignals
      } = healthInfo

      const { elu, heapUsed, heapTotal } = currentHealth
      const heapUsedMb = Math.round(heapUsed / 1024 / 1024)
      const now = Date.now()

      if (batchStartedAt === null) {
        batchStartedAt = now
      }

      signalsCache.addServiceSignal(serviceId, 'elu', {
        workerId,
        value: Math.round(elu * 100) / 100,
        timestamp: now
      })
      signalsCache.addServiceSignal(serviceId, 'heap', {
        workerId,
        value: heapUsedMb,
        timestamp: now
      })
      heapTotalByService[serviceId] = heapTotal

      // The signals of the application do not say which worker sent them: the event does
      for (const signal of healthSignals ?? []) {
        if (typeof signal.type !== 'string' || kReservedSignals.includes(signal.type)) {
          continue
        }

        signalsCache.addServiceSignal(serviceId, signal.type, {
          workerId: signal.workerId ?? workerId,
          value: signal.value,
          timestamp: signal.timestamp ?? now
        })

        if (Number.isFinite(signal.value)) {
          // ICC divides by the threshold: one which is not a positive number is not sent, and ICC uses its own
          if (Number.isFinite(signal.threshold) && signal.threshold > 0) {
            applicationThresholds[serviceId] ??= {}
            applicationThresholds[serviceId][signal.type] = signal.threshold
          }

          if (signal.value >= (applicationThresholds[serviceId]?.[signal.type] ?? Infinity)) {
            batchHasHighValue = true
          }
        }
      }

      if (elu > eluBatchThreshold || heapUsedMb > heapBatchThresholdMb) {
        batchHasHighValue = true
      }
    }
    runtime.on('application:worker:health:metrics', healthMetricsListener)

    if (requestCountsListener) {
      app.metrics.off('metrics', requestCountsListener)
      requestCountsListener = null
    }

    // Before v4 the HTTP metrics reset on every read by default: reading them takes the requests away from
    // Prometheus, and so from the charts of ICC. They are only read when they are not reset.
    const resetHttpMetrics = runtime.getRuntimeConfig(true).metrics?.resetHttpMetrics
    const isResetDisabled = resetHttpMetrics === false || resetHttpMetrics === 'false'
    const isHttpMetricsReset = semver.major(runtimeVersion) < 4 && !isResetDisabled

    if (isHttpMetricsReset) {
      app.log.warn(
        'The requests per second are not sent to ICC: the HTTP metrics are reset on every read, so reading them ' +
        'would take the requests away from Prometheus. To send them, set metrics.resetHttpMetrics to false ' +
        '(Watt 3.77 or later) or upgrade to Watt 4.'
      )
    } else {
      requestCountsListener = async ({ metrics, workers, timestamp }) => {
        // ICC can change the label at runtime (updateMetricsConfig)
        const serviceLabel = runtime.getRuntimeConfig(true).metrics?.applicationLabel ?? 'serviceId'
        const requestCounts = getRequestCountsMetric(metrics, serviceLabel)
        const requestsDelta = getRequestsDelta(requestCounts, workers, previousRequestCountByThread)
        previousRequestCountByThread = requestsDelta.requestCountByThread

        // The first read is only where the next one starts from: its requests are of an unknown time
        const from = requestCountsFrom
        requestCountsFrom = timestamp
        if (from !== null) {
          await sendRequestCounts(from, timestamp, requestsDelta.workerRequests)
        }
      }
      app.metrics.on('metrics', requestCountsListener)
    }

    await sendReadyStatus()
  }
  app.setupHealthSignals = setupHealthSignals

  async function sendReadyStatus () {
    const scalerUrl = app.instanceConfig?.iccServices?.scaler?.url
    const applicationId = app.instanceConfig?.applicationId
    const runtimeId = app.getRuntimeId()
    const timestamp = Date.now()
    const authHeaders = await app.getAuthorizationHeaders()

    const { statusCode, body } = await request(`${scalerUrl}/ready`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders
      },
      body: JSON.stringify({ applicationId, runtimeId, timestamp })
    })

    if (statusCode !== 200) {
      const error = await body.text()
      app.log.error({ error }, 'Failed to send the instance ready status to scaler')
    }
  }

  // Sends the requests each worker received in [from, to]: [{ serviceId, workerId, requests }]. They are not sent again on a failure: the scaler
  // shows the latest ones.
  async function sendRequestCounts (from, to, requests) {
    const scalerUrl = app.instanceConfig?.iccServices?.scaler?.url
    const applicationId = app.instanceConfig?.applicationId
    const runtimeId = app.getRuntimeId()
    const { entrypoint } = app.watt.runtime.getRuntimeConfig(true)
    const entrypoints = []
    if (entrypoint) {
      entrypoints.push(entrypoint)
    }
    const authHeaders = await app.getAuthorizationHeaders()

    const { statusCode, body } = await request(`${scalerUrl}/request-counts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders
      },
      body: JSON.stringify({ applicationId, runtimeId, entrypoints, from, to, requests })
    })

    // An older ICC does not have the route: warn once, it can be updated at any time
    if (statusCode === 404) {
      await body.dump()
      if (!isRequestCountsUnsupported) {
        isRequestCountsUnsupported = true
        app.log.warn('The scaler does not support request counts, update ICC to get the requests per second')
      }
      return
    }
    isRequestCountsUnsupported = false

    if (statusCode !== 200) {
      const error = await body.text()
      app.log.error({ error }, 'Failed to send request counts to scaler')
      return
    }
    await body.dump()
  }

  async function sendHealthSignals (rawSignals, batchStartedAt) {
    const scalerUrl = app.instanceConfig?.iccServices?.scaler?.url
    const applicationId = app.instanceConfig?.applicationId
    const authHeaders = await app.getAuthorizationHeaders()

    // Transform signals to the format expected by ICC LoadPredictor
    // Format: { serviceId: { elu: { options, workers: { workerId: { values: [[ts, val], ...] } } } } }
    const signals = {}
    for (const [serviceId, serviceSignals] of Object.entries(rawSignals)) {
      const eluWorkerMetrics = {}
      const heapWorkerMetrics = {}

      for (const [workerId, values] of Object.entries(serviceSignals.elu || {})) {
        eluWorkerMetrics[workerId] = { values }
      }
      for (const [workerId, values] of Object.entries(serviceSignals.heap || {})) {
        heapWorkerMetrics[workerId] = { values }
      }

      signals[serviceId] = {
        elu: {
          options: { threshold: eluThreshold },
          workers: eluWorkerMetrics
        },
        heap: {
          options: {
            threshold: heapThresholdMb,
            heapTotal: heapTotalByService[serviceId] || 0
          },
          workers: heapWorkerMetrics
        }
      }

      // Nothing is added for the applications which send no signal: the payload is the one ICC always received
      for (const type of Object.keys(serviceSignals)) {
        if (kReservedSignals.includes(type)) {
          continue
        }

        const workers = {}

        for (const [workerId, entries] of Object.entries(serviceSignals[type] || {})) {
          const values = entries.filter(([, value]) => Number.isFinite(value))

          if (values.length > 0) {
            workers[workerId] = { values }
          }
        }

        if (Object.keys(workers).length > 0) {
          const threshold = applicationThresholds[serviceId]?.[type]
          signals[serviceId][type] = { options: threshold === undefined ? {} : { threshold }, workers }
        }
      }
    }

    const runtimeId = app.getRuntimeId()

    const { statusCode, body } = await request(`${scalerUrl}/signals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders
      },
      body: JSON.stringify({ applicationId, runtimeId, signals, batchStartedAt })
    })

    if (statusCode !== 200) {
      const error = await body.text()
      app.log.error({ error }, 'Failed to send health signals to scaler')
      return
    }

    const { alerts = [] } = await body.json()
    const promises = []

    for (const alert of alerts) {
      const { serviceId, workerId, alertId } = alert
      const promise = app.sendFlamegraphs({
        serviceIds: [serviceId],
        workerIds: [workerId],
        alertId
      })
      promises.push(promise)
    }
    const results = await Promise.allSettled(promises)

    for (const result of results) {
      if (result.status === 'rejected') {
        app.log.error({ err: result.reason }, 'Failed to send a flamegraph')
      }
    }
  }
}

export default healthSignals
export { getRequestsDelta }

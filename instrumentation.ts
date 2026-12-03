import { SeverityNumber } from '@opentelemetry/api-logs'
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs'

const token = process.env.NEXT_PUBLIC_POSTHOG_KEY?.trim()
const host = process.env.NEXT_PUBLIC_POSTHOG_HOST?.trim().replace(/\/$/, '')
const isNodeRuntime = process.env.NEXT_RUNTIME === 'nodejs'

if ((!token || !host) && process.env.NODE_ENV !== 'production') {
  const missingVariable = !token ? 'NEXT_PUBLIC_POSTHOG_KEY' : 'NEXT_PUBLIC_POSTHOG_HOST'
  console.warn(
    `${missingVariable} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${missingVariable} is configured`,
  )
}

// This provider is intentionally separate from the global OTel logger so only logs added by this integration are exported.
export const posthogLoggerProvider =
  token && host && isNodeRuntime
    ? new LoggerProvider({
        resource: resourceFromAttributes({ 'service.name': 'serverless-storefront' }),
        processors: [
          new BatchLogRecordProcessor({
            exporter: new OTLPLogExporter({
              url: `${host}/i/v1/logs`,
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
              },
            }),
          }),
        ],
      })
    : null

const checkoutLogger = posthogLoggerProvider?.getLogger('posthog.storefront.checkout')

export function logCheckoutLifecycle(
  body: string,
  attributes: Record<string, string | number | boolean>,
) {
  checkoutLogger?.emit({
    body,
    severityNumber: SeverityNumber.INFO,
    attributes,
  })
}

export function register() {
  // Logger setup occurs during module initialization; no global logger is registered.
}

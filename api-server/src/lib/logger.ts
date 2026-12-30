import pino, { type DestinationStream } from "pino";
import { safeLogArguments, safeLogFields } from "./logPrivacy";
import { traceFields } from "./requestTrace";

export function createApplicationLogger(destination?: DestinationStream) {
  const isProduction = process.env.NODE_ENV === "production";
  return pino({
    level: process.env.LOG_LEVEL ?? "info",
    mixin: () => safeLogFields(traceFields()),
    // A field supplied by a caller cannot override the authoritative trace context.
    mixinMergeStrategy: (fields, trace) => ({ ...fields, ...trace }),
    // Transform before Pino's error serializer can expand raw exception details.
    hooks: {
      logMethod(args, method) {
        return method.apply(this, safeLogArguments(args) as typeof args);
      },
    },
    ...(isProduction || destination
      ? {}
      : {
          transport: {
            target: "pino-pretty",
            options: { colorize: true },
          },
        }),
  }, destination);
}

export const logger = createApplicationLogger();

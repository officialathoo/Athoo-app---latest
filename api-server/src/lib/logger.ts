import pino from "pino";
import { safeLogArguments } from "./logPrivacy";
import { traceFields } from "./requestTrace";

const isProduction = process.env.NODE_ENV === "production";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  mixin: () => ({ ...traceFields() }),
  // Transform before Pino's error serializer can expand raw exception details.
  hooks: {
    logMethod(args, method) {
      return method.apply(this, safeLogArguments(args) as typeof args);
    },
  },
  ...(isProduction
    ? {}
    : {
        transport: {
          target: "pino-pretty",
          options: { colorize: true },
        },
      }),
});

import { TextGenerationError } from "@t3tools/contracts/git";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";

export function isEtraResponsesPort(port: string | undefined): port is string {
  return port !== undefined && /^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535;
}

export function etraLocalModel(host: NodeJS.ProcessEnv) {
  const { T3_ETRA_MODEL: model, T3_ETRA_RESPONSES_PORT: port } = host;
  if (
    !isEtraResponsesPort(port) ||
    !model ||
    model.trim() !== model ||
    model === "Default" ||
    /(?! )[\p{C}\p{Z}]/u.test(model)
  ) {
    return undefined;
  }
  return { model, port };
}

// Only conversation turns run inside the ETRA writer.
export const disabledHostGeneration = TextGenerationOperations.fromRunner("ETRA", ({ operation }) =>
  Effect.fail(
    new TextGenerationError({
      operation,
      detail: "ETRA disables text generation outside the isolated workspace.",
    }),
  ),
);

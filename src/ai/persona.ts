import { fileURLToPath } from "node:url";

import { readPromptFile } from "./prompt-file.ts";

const PERSONA_PATH = fileURLToPath(new URL("./persona.md", import.meta.url));

export async function loadPersona(): Promise<string> {
  return readPromptFile(PERSONA_PATH);
}

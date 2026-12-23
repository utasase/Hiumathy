import { fileURLToPath } from "node:url";

import { buildSaseKnowledge, loadSaseFacts } from "./knowledge.ts";
import { readPromptFile } from "./prompt-file.ts";

const PERSONA_PATH = fileURLToPath(new URL("./persona.md", import.meta.url));

export async function loadPersona(): Promise<string> {
  return readPromptFile(PERSONA_PATH);
}

// The bot's system prompt before any announcements are read; no posts are fetched here.
export async function loadSystemPrompt(): Promise<string> {
  const knowledge = buildSaseKnowledge(await loadSaseFacts(), []);
  return [await loadPersona(), knowledge.block].join("\n\n");
}

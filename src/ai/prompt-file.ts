import { basename } from "node:path";

// Prompt files are read at startup, so a missing or blank one stops the bot at deploy instead of
// quietly sending the model no instructions.
export async function readPromptFile(path: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`${basename(path)} not found: ${path}`);
  const text = (await file.text()).trim();
  if (text === "") throw new Error(`${basename(path)} is empty: ${path}`);
  return text;
}

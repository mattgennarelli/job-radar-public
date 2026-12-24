/** Text of an uploaded resume (PDF, DOCX or plain text). */
import "server-only";
import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";

export async function resumeText(name: string, bytes: Uint8Array): Promise<string | null> {
  const ext = name.toLowerCase().split(".").pop();
  try {
    if (ext === "pdf") return (await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: false })).text.join("\n");
    if (ext === "docx") return (await mammoth.extractRawText({ buffer: Buffer.from(bytes) })).value;
    if (ext === "txt") return new TextDecoder().decode(bytes);
  } catch { return null; }
  return null;
}

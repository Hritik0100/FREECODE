declare module "pdf-parse" {
  export default function parse(buffer: Buffer | Uint8Array): Promise<{ text: string; numpages: number }>;
}

declare module "@huggingface/transformers" {
  export function pipeline(
    task: string,
    model: string,
  ): Promise<(texts: string[]) => Promise<Array<{ embedding: number[] }>>>;
}

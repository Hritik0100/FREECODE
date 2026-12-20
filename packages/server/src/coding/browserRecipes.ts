import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Learned browser steps per page.
 *
 * A form with five file inputs (jpg / pdf / xlsx / …) costs several snapshot →
 * guess → look cycles the first time. Once the agent knows which selector is
 * which, it stores that map here; the next visit prints the saved steps and the
 * whole job is one `browser action=batch` call. Steps are plain action argument
 * arrays (`["upload", "input#photo", "/abs/a.jpg"]`), so a recipe can be replayed
 * verbatim with `browser action=recipe value=run`.
 */

export type BrowserRecipe = {
  url: string;
  notes?: string;
  steps: string[][];
  savedAt: string;
  runs?: number;
};

type RecipeFile = { version: 1; recipes: Record<string, BrowserRecipe> };

export function recipesPath(): string {
  return (
    process.env.TUISEARCH_BROWSER_RECIPES ||
    join(homedir(), ".config", "freecode", "coding", "browser-recipes.json")
  );
}

/** Host + path, so `?utm=…` style noise and trailing slashes do not split a site into many recipes. */
export function recipeKey(input: string): string {
  try {
    const url = new URL(input);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    return `${url.hostname.toLowerCase()}${path}`;
  } catch {
    return input.trim().toLowerCase();
  }
}

async function readStore(): Promise<RecipeFile> {
  try {
    const raw = await readFile(recipesPath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<RecipeFile>;
    const recipes = parsed && typeof parsed.recipes === "object" && parsed.recipes ? parsed.recipes : {};
    return { version: 1, recipes };
  } catch {
    return { version: 1, recipes: {} };
  }
}

async function writeStore(store: RecipeFile): Promise<void> {
  const file = recipesPath();
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  await writeFile(temp, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  await rename(temp, file);
}

export async function listRecipes(): Promise<BrowserRecipe[]> {
  const store = await readStore();
  return Object.values(store.recipes).sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1));
}

export async function getRecipe(url: string): Promise<BrowserRecipe | null> {
  const store = await readStore();
  return store.recipes[recipeKey(url)] ?? null;
}

export async function saveRecipe(url: string, steps: string[][], notes?: string): Promise<BrowserRecipe> {
  const store = await readStore();
  const key = recipeKey(url);
  const previous = store.recipes[key];
  const recipe: BrowserRecipe = {
    url: url.trim(),
    notes: notes?.trim() || previous?.notes || "",
    steps,
    savedAt: new Date().toISOString(),
    runs: previous?.runs ?? 0,
  };
  store.recipes[key] = recipe;
  await writeStore(store);
  return recipe;
}

export async function forgetRecipe(url: string): Promise<boolean> {
  const store = await readStore();
  const key = recipeKey(url);
  if (!store.recipes[key]) return false;
  delete store.recipes[key];
  await writeStore(store);
  return true;
}

export async function bumpRecipeRuns(url: string): Promise<void> {
  const store = await readStore();
  const key = recipeKey(url);
  const recipe = store.recipes[key];
  if (!recipe) return;
  recipe.runs = (recipe.runs ?? 0) + 1;
  await writeStore(store);
}

/** One-line-per-step preview used in tool output and the agent prompt. */
export function formatRecipe(recipe: BrowserRecipe): string {
  const steps = recipe.steps.map((step, index) => `  ${index + 1}. ${step.join(" ")}`).join("\n");
  return [
    `learned recipe for ${recipeKey(recipe.url)} (${recipe.steps.length} step${recipe.steps.length === 1 ? "" : "s"}${recipe.runs ? `, run ${recipe.runs}x` : ""})`,
    recipe.notes ? `  note: ${recipe.notes}` : "",
    steps,
  ]
    .filter(Boolean)
    .join("\n");
}

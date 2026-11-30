import { readPet, renderPet } from "../pet.ts";
import { PET_WINDOW_RETIRED_NOTICE, petPalette } from "../../pet/config.ts";
import { loadPetConfig } from "../pet-config.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, cwd, stateDir } = context;
    const fail: CommandContext["fail"] = context.fail;
    if (args.includes("--window")) {
      if (args.some(arg => !["--window", "--close"].includes(arg))) return fail("usage: ahub pet --window [--close]");
      return console.log(PET_WINDOW_RETIRED_NOTICE);
    }
    if (args.includes("--palette")) {
      if (args.length !== 2 || args[0] !== "--palette") return fail("usage: ahub pet [--short] | --window [--close] | --palette <blue|teal|violet|ochre>");
      if (!petPalette(args[1])) return fail("Unknown pet palette; use blue, teal, violet or ochre (a/b/c/d).");
      return console.log(PET_WINDOW_RETIRED_NOTICE);
    }
    if (args.some(arg => arg !== "--short")) return fail("usage: ahub pet [--short] | --window [--close] | --palette <blue|teal|violet|ochre>");
    const short = args.includes("--short");
    let character: import("../../pet/frame.ts").CharacterId | undefined;
    try { character = loadPetConfig(cwd).character; } catch { /* explicit structural reads remain available with malformed presentation config */ }
    const text = renderPet(readPet(stateDir), short, character);
    process.stdout.write(short ? text : text + "\n");
  }

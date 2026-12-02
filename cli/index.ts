#!/usr/bin/env bun
import { styleText } from "node:util";
import { type CommandDef, defineCommand, runMain } from "citty";
import { listCommand } from "./list.ts";
import { openCommand } from "./open.ts";
import { shellInitCommand } from "./shell-init.ts";
import { taskCommand } from "./task.ts";

/**
 * Wrap each command's `run` so failures print just the error message rather
 * than citty's default of dumping the whole error object with its stack.
 * Usage errors are thrown before `run` and still get citty's handling.
 */
function withCleanErrors(cmd: CommandDef<any>): CommandDef<any> {
  const subCommands = cmd.subCommands as
    | Record<string, CommandDef<any>>
    | undefined;
  const run = cmd.run;
  return {
    ...cmd,
    subCommands: subCommands
      ? Object.fromEntries(
          Object.entries(subCommands).map(([k, v]) => [k, withCleanErrors(v)]),
        )
      : undefined,
    run: run
      ? async (ctx) => {
          try {
            return await run(ctx);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error(styleText("red", `✗ ${message}`));
            process.exit(1);
          }
        }
      : undefined,
  };
}

export const main = withCleanErrors(
  defineCommand({
    meta: {
      name: "desk-cli",
      description: "Personal workspace manager for git-based work",
    },
    subCommands: {
      open: openCommand,
      task: taskCommand,
      list: listCommand,
      "shell-init": shellInitCommand,
    },
  }),
);

if (import.meta.main) {
  runMain(main);
}

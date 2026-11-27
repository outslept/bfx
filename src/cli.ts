#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { parseArgs, stripVTControlCharacters, styleText } from "node:util";
import type { RuntimeOptions } from "./index.ts";
import { Interpreter, Lexer, Op, Parser, disassemble } from "./index.ts";

const VERSION = "1.0.0";
const MAX_SOURCE_SIZE = 10 * 1024 * 1024; // 10 MB
const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_USAGE = 2;

const KNOWN_OPTIONS = [
  "--disasm",
  "--eval",
  "--help",
  "--input",
  "--max-steps",
  "--max-tape-size",
  "--no-color",
  "--no-grow",
  "--no-jit",
  "--stats",
  "--tape-size",
  "--version",
] as const;

const STRING_OPTIONS = new Set(["eval", "input", "max-steps", "max-tape-size", "tape-size"]);
const BYTE_CHUNKS: ReadonlyArray<Buffer> = Array.from({ length: 256 }, (_, i) => Buffer.from([i]));

interface StreamMode {
  rich: boolean;
  color: boolean;
}

interface CliOptions {
  help: boolean;
  version: boolean;
  noColor: boolean;
  disasm: boolean;
  stats: boolean;
  noGrow: boolean;
  noJit: boolean;
  evalCode: string | undefined;
  inputText: string | undefined;
  maxSteps: number | undefined;
  tapeSize: number | undefined;
  maxTapeSize: number | undefined;
  sourceFile: string;
}

class CliError extends Error {
  readonly kind = "CliError" as const;

  constructor(
    message: string,
    readonly exitCode: number,
    readonly details: Array<[label: string, value: string]> = [],
    readonly recovery?: { label: string; command: string },
  ) {
    super(message);
  }
}

function isCliError(error: unknown): error is CliError {
  return (
    typeof error === "object" && error !== null && "kind" in error && error.kind === "CliError"
  );
}

function resolveStreamMode(
  stream: NodeJS.WriteStream,
  noColorOpt: boolean,
  env: NodeJS.ProcessEnv = process.env,
): StreamMode {
  const rich = Boolean(stream.isTTY && env.TERM !== "dumb" && !env.VERCEL_ACCESSIBLE);
  if (noColorOpt || env.NO_COLOR) {
    return { rich, color: false };
  }
  if (env.FORCE_COLOR !== undefined) {
    return { rich, color: env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "" };
  }
  return { rich, color: rich };
}

function sanitizeText(input: string): string {
  return stripVTControlCharacters(input).replaceAll(/[\p{Cc}\p{Cf}]/gu, "");
}

function suggestOption(unknown: string): string | undefined {
  if (!unknown.startsWith("-")) {
    return undefined;
  }
  const norm = unknown.replace(/^-+/, "").toLowerCase();
  if (!norm) {
    return undefined;
  }
  return KNOWN_OPTIONS.find((opt) => {
    const target = opt.slice(2);
    return target.startsWith(norm) || norm.startsWith(target);
  });
}

function showHelp(noColorOpt: boolean): void {
  const mode = resolveStreamMode(process.stdout, noColorOpt);
  const styled = mode.rich && mode.color;
  const bold = (s: string): string => (styled ? styleText("bold", s) : s);
  const dim = (s: string): string => (styled ? styleText("dim", s) : s);
  const heading = (s: string): string => (styled ? styleText(["bold", "magenta"], s) : s);
  const cmd = (s: string): string => (styled ? styleText("cyan", s) : s);

  const help = `${bold("bfx")} <file> [options]
${bold("bfx")} -e <code> [options]

${dim("Execute a Brainfuck program from a file, inline code, or stdin")}

${heading("Arguments:")}
  <file>                   Path to a Brainfuck source file, or - for stdin

${heading("Options:")}
  ${bold("-e, --eval")} <code>        Execute inline Brainfuck source code
  ${bold("-i, --input")} <text>       Provide input bytes for ',' instructions
  ${bold("--disasm")}                 Print optimized bytecode and exit
  ${bold("--stats")}                  Print execution metrics to stderr on completion
  ${bold("--no-jit")}                 Disable JS JIT compilation and use bytecode VM
  ${bold("--max-steps")} <n>          Abort execution after <n> VM instructions
  ${bold("--tape-size")} <n>          Initial tape size in cells (default: 65536)
  ${bold("--max-tape-size")} <n>      Hard upper limit on tape size in cells
  ${bold("--no-grow")}                Disable dynamic tape auto-expansion
  ${bold("-h, --help")}               Show help for the command
  ${bold("--no-color")}               Disable color output
  ${bold("-v, --version")}            Print the CLI version

${heading("Examples:")}
  Execute a Brainfuck file
    ${cmd("bfx hello.bf")}

  Execute a file with inline input and stats
    ${cmd("bfx hello.b -i h --stats")}

  Execute inline code
    ${cmd('bfx -e "+++++[>++++++++<-]>+."')}

  Inspect compiled bytecode
    ${cmd("bfx --disasm hello.bf")}

${heading("Notes:")}
  Source input is UTF-8 text up to 10 MB. Program output is written as raw bytes to stdout.
`;
  process.stdout.write(help);
}

function printStats(
  instructions: number,
  steps: number,
  cellsUsed: number,
  elapsedMs: number,
  noColorOpt: boolean,
): void {
  const { rich, color } = resolveStreamMode(process.stderr, noColorOpt);
  const line = `[stats] instructions: ${instructions} | steps: ${steps} | cells: ${cellsUsed} | time: ${elapsedMs.toFixed(2)}ms`;
  const formatted = rich && color ? styleText("dim", line) : line;
  process.stderr.write(`${formatted}\n`);
}

function printError(err: CliError, noColorOpt: boolean): void {
  const { rich, color } = resolveStreamMode(process.stderr, noColorOpt);
  const safeMessage = sanitizeText(err.message);
  const lines: Array<string> = [];

  if (rich) {
    const glyph = color ? styleText("red", "✗") : "✗";
    const headline = color ? styleText("bold", safeMessage) : safeMessage;
    lines.push(`${glyph} ${headline}`);
  } else {
    const prefix = color ? styleText("red", "Error:") : "Error:";
    lines.push(`${prefix} ${safeMessage}`);
  }

  for (const [label, value] of err.details) {
    lines.push(`  ${label.padEnd(16)}${sanitizeText(value)}`);
  }

  if (err.recovery) {
    const recCmd = rich && color ? styleText("cyan", err.recovery.command) : err.recovery.command;
    lines.push("", `  ${err.recovery.label}:`, `    ${recCmd}`);
  }

  process.stderr.write(`${lines.join("\n")}\n`);
}

function parsePositiveInt(raw: string, flagName: string): number {
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new CliError(
      `Invalid value "${raw}" for ${flagName}. Expected a positive integer.`,
      EXIT_USAGE,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new CliError(`Value for ${flagName} exceeds safe integer range.`, EXIT_USAGE);
  }
  return value;
}

function parseCliArgs(args: Array<string>): CliOptions {
  const parsed = parseArgs({
    args,
    options: {
      disasm: { type: "boolean" },
      eval: { type: "string", short: "e" },
      help: { type: "boolean", short: "h" },
      input: { type: "string", short: "i" },
      "max-steps": { type: "string" },
      "max-tape-size": { type: "string" },
      "no-color": { type: "boolean" },
      "no-grow": { type: "boolean" },
      "no-jit": { type: "boolean" },
      stats: { type: "boolean" },
      "tape-size": { type: "string" },
      version: { type: "boolean", short: "v" },
    },
    strict: false,
    allowPositionals: true,
    tokens: true,
  });

  let help = false;
  let version = false;
  let noColor = false;
  let disasm = false;
  let stats = false;
  let noGrow = false;
  let noJit = false;
  let evalCode: string | undefined;
  let inputText: string | undefined;
  let maxStepsRaw: string | undefined;
  let tapeSizeRaw: string | undefined;
  let maxTapeSizeRaw: string | undefined;
  let unknownOption: string | undefined;
  let missingValueOption: string | undefined;

  for (const token of parsed.tokens) {
    if (token.kind !== "option") {
      continue;
    }

    if (STRING_OPTIONS.has(token.name)) {
      if (token.value === undefined) {
        missingValueOption ??= token.rawName;
        continue;
      }
      if (token.name === "eval") {
        evalCode = token.value;
      } else if (token.name === "input") {
        inputText = token.value;
      } else if (token.name === "max-steps") {
        maxStepsRaw = token.value;
      } else if (token.name === "tape-size") {
        tapeSizeRaw = token.value;
      } else if (token.name === "max-tape-size") {
        maxTapeSizeRaw = token.value;
      }
      continue;
    }

    if (token.value !== undefined) {
      unknownOption ??= token.rawName;
      continue;
    }

    if (token.name === "help" && token.rawName !== "--no-help") {
      help = true;
    } else if (token.name === "version" && token.rawName !== "--no-version") {
      version = true;
    } else if (token.name === "no-color" && token.rawName === "--no-color") {
      noColor = true;
    } else if (token.name === "no-grow" && token.rawName === "--no-grow") {
      noGrow = true;
    } else if (token.name === "no-jit" && token.rawName === "--no-jit") {
      noJit = true;
    } else if (token.name === "disasm" && token.rawName === "--disasm") {
      disasm = true;
    } else if (token.name === "stats" && token.rawName === "--stats") {
      stats = true;
    } else {
      unknownOption ??= token.rawName;
    }
  }

  const base: CliOptions = {
    help: false,
    version: false,
    noColor,
    disasm,
    stats,
    noGrow,
    noJit,
    evalCode,
    inputText,
    maxSteps: undefined,
    tapeSize: undefined,
    maxTapeSize: undefined,
    sourceFile: "",
  };

  if (help || (parsed.positionals[0] === "help" && !unknownOption && evalCode === undefined)) {
    return { ...base, help: true };
  }

  if (unknownOption) {
    const suggestion = suggestOption(unknownOption);
    const hint = suggestion ? ` Did you mean ${suggestion}?` : "";
    throw new CliError(`Unknown option ${unknownOption} for bfx.${hint}`, EXIT_USAGE, [], {
      label: "See all options",
      command: "bfx --help",
    });
  }

  if (missingValueOption) {
    throw new CliError(`Option ${missingValueOption} requires a value.`, EXIT_USAGE, [], {
      label: "See usage",
      command: "bfx --help",
    });
  }

  if (version) {
    return { ...base, version: true };
  }

  const maxSteps =
    maxStepsRaw !== undefined ? parsePositiveInt(maxStepsRaw, "--max-steps") : undefined;
  const tapeSize =
    tapeSizeRaw !== undefined ? parsePositiveInt(tapeSizeRaw, "--tape-size") : undefined;
  const maxTapeSize =
    maxTapeSizeRaw !== undefined ? parsePositiveInt(maxTapeSizeRaw, "--max-tape-size") : undefined;

  if (tapeSize !== undefined && maxTapeSize !== undefined && maxTapeSize < tapeSize) {
    throw new CliError(
      `--max-tape-size (${maxTapeSize}) cannot be smaller than --tape-size (${tapeSize}).`,
      EXIT_USAGE,
    );
  }

  if (evalCode !== undefined) {
    if (parsed.positionals.length > 0) {
      throw new CliError("Can't combine --eval with a file argument.", EXIT_USAGE, [], {
        label: "See usage",
        command: "bfx --help",
      });
    }
    return { ...base, maxSteps, tapeSize, maxTapeSize };
  }

  if (parsed.positionals.length === 0) {
    throw new CliError("Can't execute without a file argument or --eval.", EXIT_USAGE, [], {
      label: "Pass a file, inline code, or read from stdin",
      command: "bfx <FILE>",
    });
  }

  if (parsed.positionals.length > 1) {
    throw new CliError(
      `Can't execute bfx. Expected 1 file argument, got ${parsed.positionals.length}.`,
      EXIT_USAGE,
      [],
      { label: "See usage", command: "bfx --help" },
    );
  }

  return {
    ...base,
    maxSteps,
    tapeSize,
    maxTapeSize,
    sourceFile: parsed.positionals[0] ?? "",
  };
}

function readSource(opts: CliOptions): string {
  if (opts.evalCode !== undefined) {
    if (Buffer.byteLength(opts.evalCode, "utf8") > MAX_SOURCE_SIZE) {
      throw new CliError("Can't execute --eval. Source exceeds the 10 MB limit.", EXIT_ERROR, [
        ["Limit", "10 MB"],
      ]);
    }
    return opts.evalCode;
  }

  const { sourceFile } = opts;
  if (sourceFile === "-") {
    if (process.stdin.isTTY) {
      throw new CliError("Can't read from stdin without piped input.", EXIT_USAGE, [], {
        label: "Pipe a program to stdin",
        command: "bfx -",
      });
    }
    const buf = readFileSync(0);
    if (buf.byteLength > MAX_SOURCE_SIZE) {
      throw new CliError("Can't read stdin. Source exceeds the 10 MB limit.", EXIT_ERROR, [
        ["Limit", "10 MB"],
      ]);
    }
    return buf.toString("utf8");
  }

  const stat = statSync(sourceFile, { throwIfNoEntry: false });
  if (!stat) {
    throw new CliError(`Couldn't find file ${sourceFile}.`, EXIT_ERROR, [], {
      label: "Check the file path, then run",
      command: "bfx <FILE>",
    });
  }
  if (stat.isDirectory()) {
    throw new CliError(
      `Can't execute ${sourceFile}. Path is a directory, not a file.`,
      EXIT_ERROR,
      [],
      { label: "Pass a Brainfuck source file", command: "bfx <FILE>" },
    );
  }
  if (stat.size > MAX_SOURCE_SIZE) {
    throw new CliError(`Can't read ${sourceFile}. Source exceeds the 10 MB limit.`, EXIT_ERROR, [
      ["Limit", "10 MB"],
    ]);
  }
  return readFileSync(sourceFile, "utf8");
}

function resolveProgramInput(
  opts: CliOptions,
  program: { op: Int32Array },
): Uint8Array | string | undefined {
  if (opts.inputText !== undefined) {
    return opts.inputText;
  }
  if (opts.sourceFile !== "-" && !process.stdin.isTTY && program.op.includes(Op.In)) {
    return readFileSync(0);
  }
  return undefined;
}

function formatRuntimeError(error: unknown, sourceLabel: string, sourceFile: string): CliError {
  const raw =
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
      ? error.message
      : String(error);
  const syntaxMatch = /^Unmatched '(\[|\])' at (\d+):(\d+)$/.exec(raw);
  if (syntaxMatch) {
    const [, bracket, line, col] = syntaxMatch;
    return new CliError(`${sourceLabel}:${line}:${col} Unmatched "${bracket}".`, EXIT_ERROR);
  }
  return new CliError(
    `Failed to execute ${sourceLabel}. ${raw}.`,
    EXIT_ERROR,
    sourceFile && sourceFile !== "-" ? [["File", sourceFile]] : [],
  );
}

function isBrokenPipe(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EPIPE";
}

export function main(argv: Array<string> = process.argv.slice(2)): void {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") {
      process.exit(EXIT_OK);
    }
    throw err;
  });
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGHUP", () => process.exit(129));
  process.on("SIGTERM", () => process.exit(143));

  let noColor = argv.includes("--no-color");
  let sourceFile = "";
  let sourceLabel = "program";

  try {
    const parsed = parseCliArgs(argv);
    noColor = parsed.noColor;

    if (parsed.help) {
      showHelp(noColor);
      process.exit(EXIT_OK);
    }
    if (parsed.version) {
      process.stdout.write(`${VERSION}\n`);
      process.exit(EXIT_OK);
    }

    sourceFile = parsed.sourceFile;
    sourceLabel =
      parsed.evalCode !== undefined ? "--eval" : sourceFile === "-" ? "stdin" : sourceFile;

    const sourceCode = readSource(parsed);
    const program = new Parser().parse(new Lexer(sourceCode));

    if (parsed.disasm) {
      const out = disassemble(program);
      if (out) {
        process.stdout.write(`${out}\n`);
      }
      process.exit(EXIT_OK);
    }

    const runtimeOptions: RuntimeOptions = {
      grow: !parsed.noGrow,
      jit: !parsed.noJit,
      input: resolveProgramInput(parsed, program),
      maxSteps: parsed.maxSteps,
      maxTapeSize: parsed.maxTapeSize,
      tapeSize: parsed.tapeSize,
      onOutputByte: (byte: number) => {
        process.stdout.write(BYTE_CHUNKS[byte & 0xff]);
      },
      onOutputBurst: (byte: number, count: number) => {
        process.stdout.write(Buffer.alloc(count, byte));
      },
    };

    const interpreter = new Interpreter(program, runtimeOptions);
    const startTime = parsed.stats ? performance.now() : 0;
    interpreter.run();

    if (parsed.stats) {
      const elapsedMs = performance.now() - startTime;
      printStats(program.length, interpreter.steps, interpreter.cellsUsed, elapsedMs, noColor);
    }
  } catch (error) {
    if (isBrokenPipe(error)) {
      process.exit(EXIT_OK);
    }
    const cliError = isCliError(error) ? error : formatRuntimeError(error, sourceLabel, sourceFile);
    printError(cliError, noColor);
    process.exit(cliError.exitCode);
  }
}

if (import.meta.main) {
  main();
}

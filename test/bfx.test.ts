import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Program, RuntimeOptions } from "../src/index.ts";
import { Interpreter, Lexer, Op, Parser, disassemble } from "../src/index.ts";

function compile(src: string): Program {
  return new Parser().parse(new Lexer(src));
}

function runProgram(
  src: string,
  options: Omit<RuntimeOptions, "onOutputByte" | "onOutputBurst"> = {},
) {
  const bytes: Array<number> = [];
  const vm = new Interpreter(compile(src), {
    ...options,
    onOutputByte: (b) => {
      bytes.push(b & 0xff);
    },
    onOutputBurst: (b, count) => {
      for (let i = 0; i < count; i++) {
        bytes.push(b & 0xff);
      }
    },
  });
  vm.run();
  return { output: Buffer.from(bytes).toString("latin1"), vm };
}

function runCli(args: Array<string>, input?: string) {
  const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  return spawnSync(process.execPath, [cliPath, ...args], {
    input,
    encoding: "utf8",
  });
}

describe("bfx toolchain", () => {
  it("lexer tracks line, column, index and peek state", () => {
    const lexer = new Lexer("a+\n-!");

    const first = lexer.peek();
    expect(first).toEqual({ ch: "+", loc: { index: 1, line: 1, column: 2 } });
    expect(lexer.nextToken()).toEqual(first);

    const second = lexer.nextToken();
    expect(second).toEqual({ ch: "-", loc: { index: 3, line: 2, column: 1 } });
    expect(lexer.nextToken()).toBeNull();
  });

  it("parser optimizes clear, set, mul-add, scan and cancelling ops", () => {
    const clearSet = compile("[-]+++");
    expect([...clearSet.op]).toEqual([Op.Set]);
    expect([...clearSet.a]).toEqual([3]);

    const wrapToClear = compile("[-]+" + "-");
    expect([...wrapToClear.op]).toEqual([Op.Clear]);

    const cancelMoves = compile("><+-");
    expect(cancelMoves.length).toBe(0);

    const scans = compile("[>][<]");
    expect([...scans.op]).toEqual([Op.ScanR, Op.ScanL]);

    const mulLoop = compile("+++[->++>+++<<]");
    expect([...mulLoop.op]).toEqual([Op.Add, Op.MulAdd, Op.MulAdd, Op.Clear]);
    expect([...mulLoop.a]).toEqual([3, 1, 2, 0]);
    expect([...mulLoop.b]).toEqual([0, 2, 3, 0]);

    const mulLoopEnd = compile("[>++>+++<<-]");
    expect([...mulLoopEnd.op]).toEqual([Op.MulAdd, Op.MulAdd, Op.Clear]);
    expect([...mulLoopEnd.a]).toEqual([1, 2, 0]);
    expect([...mulLoopEnd.b]).toEqual([2, 3, 0]);

    const plusStepMul = compile("[->+++<<+>]");
    expect([...plusStepMul.op]).toEqual([Op.MulAdd, Op.MulAdd, Op.Clear]);
  });

  it("disassemble formats bytecode instructions", () => {
    const prog = compile("[-]+++[>++<-]>.");
    expect(disassemble(prog)).toBe(
      ["0: Set 3", "1: MulAdd 1 2", "2: Clear", "3: Move 1", "4: Out 1"].join("\n"),
    );
  });

  it("parser reports unmatched brackets with coordinates", () => {
    expect(() => compile("++[\n+")).toThrow("Unmatched '[' at 1:3");
    expect(() => compile("++\n  ]")).toThrow("Unmatched ']' at 2:3");
  });

  it("interpreter executes arithmetic, loops, scans, IO and tape growth in JIT and VM modes", () => {
    const helloSrc =
      "++++++++[>++++[>++>+++>+++>+<<<<-]>+>+>->>+[<]<-]>>.>---.+++++++..+++.>>.<-.<.+++.------.--------.>>+.>++.";
    expect(runProgram(helloSrc, { jit: true }).output).toBe("Hello World!\n");
    expect(runProgram(helloSrc, { jit: false }).output).toBe("Hello World!\n");

    const echoSrc = ",+.,+.,.";
    expect(runProgram(echoSrc, { input: "ab", jit: true }).output).toBe("bc\u0000");
    expect(runProgram(echoSrc, { input: new Uint8Array([65, 66]), jit: false }).output).toBe(
      "BC\u0000",
    );

    const burstSrc = "[-]>[-]+++++++++++++++++++++++++++++++++...";
    expect(runProgram(burstSrc, { jit: true }).output).toBe("!!!");
    expect(runProgram(burstSrc, { jit: false }).output).toBe("!!!");

    const growSrc = ">>>>+[<]>[>]<.>";
    const grownJit = runProgram(growSrc, { tapeSize: 2, jit: true });
    expect(grownJit.output).toBe("\u0001");
    expect(grownJit.vm.tape.length).toBeGreaterThanOrEqual(6);

    const grownVm = runProgram(growSrc, { tapeSize: 2, jit: false });
    expect(grownVm.output).toBe("\u0001");
    expect(grownVm.vm.tape.length).toBeGreaterThanOrEqual(6);
  });

  it("interpreter exposes execution metrics and state getters", () => {
    const { vm } = runProgram("+++[>++<-]>", { jit: true });
    expect(vm.pointer).toBe(1);
    expect(vm.tape[0]).toBe(0);
    expect(vm.tape[1]).toBe(6);
    expect(vm.cellsUsed).toBe(2);
    expect(vm.steps).toBeGreaterThan(0);
  });

  it("interpreter enforces tape bounds, step limits and valid opcodes", () => {
    expect(() => runProgram("<", { jit: false })).toThrow("Pointer moved left of tape");
    expect(() => runProgram("<", { jit: true })).toThrow("Pointer moved left of tape");
    expect(() => runProgram("+[-<+]", { jit: false })).toThrow("Pointer moved left of tape");
    expect(() => runProgram("+[-<+]", { jit: true })).toThrow("Pointer moved left of tape");
    expect(() => runProgram("[<]", { jit: false })).not.toThrow();
    expect(() => runProgram("+[<]", { jit: false })).toThrow("Pointer moved left of tape");
    expect(() => runProgram("+[<]", { jit: true })).toThrow("Pointer moved left of tape");

    expect(() => runProgram(">>>+", { tapeSize: 2, grow: false, jit: false })).toThrow(
      "Tape overflow at cell 3",
    );
    expect(() => runProgram(">>>+", { tapeSize: 2, grow: false, jit: true })).toThrow(
      "Tape overflow at cell 3",
    );
    expect(() => runProgram(">>>+", { tapeSize: 2, maxTapeSize: 3, jit: false })).toThrow(
      "Tape size exceeded hard cap: 3",
    );
    expect(() => runProgram(">>>+", { tapeSize: 2, maxTapeSize: 3, jit: true })).toThrow(
      "Tape size exceeded hard cap: 3",
    );

    const inf = compile("+[><]");
    expect(() => new Interpreter(inf, { maxSteps: 5 }).run()).toThrow("Step limit exceeded: 5");

    const badProgram: Program = {
      op: new Int32Array([999]),
      a: new Int32Array([0]),
      b: new Int32Array([0]),
      length: 1,
    };
    expect(() => new Interpreter(badProgram, { jit: false }).run()).toThrow(
      "Unknown opcode 999 at ip=0",
    );
  });

  it("cli handles flags, files, eval, input, disasm, stats, stdin and error exit codes", () => {
    const help = runCli(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("bfx <file> [options]");

    const ver = runCli(["--version"]);
    expect(ver.status).toBe(0);
    expect(ver.stdout).toBe("1.0.0\n");

    const evalRes = runCli(["-e", "+++++++++++++++++++++++++++++++++."]);
    expect(evalRes.status).toBe(0);
    expect(evalRes.stdout).toBe("!");

    const inputRes = runCli(["-e", ",+.", "-i", "A"]);
    expect(inputRes.status).toBe(0);
    expect(inputRes.stdout).toBe("B");

    const pipedInputRes = runCli(["-e", ",+."], "A");
    expect(pipedInputRes.status).toBe(0);
    expect(pipedInputRes.stdout).toBe("B");

    const stdinSourceRes = runCli(["-"], "+++++++++++++++++++++++++++++++++.");
    expect(stdinSourceRes.status).toBe(0);
    expect(stdinSourceRes.stdout).toBe("!");

    const disasmRes = runCli(["--disasm", "-e", "[-]+++."]);
    expect(disasmRes.status).toBe(0);
    expect(disasmRes.stdout).toBe("0: Set 3\n1: Out 1\n");

    const statsRes = runCli(["--stats", "--no-jit", "-e", "+++."]);
    expect(statsRes.status).toBe(0);
    expect(statsRes.stdout).toBe("\u0003");
    expect(statsRes.stderr).toMatch(/\[stats\] instructions: 2 \| steps: 2 \| cells: 1 \| time:/);

    const stepErr = runCli(["-e", "+[><]", "--max-steps", "5"]);
    expect(stepErr.status).toBe(1);
    expect(stepErr.stderr).toMatch(/Step limit exceeded: 5/);

    const unknownOpt = runCli(["--disas"]);
    expect(unknownOpt.status).toBe(2);
    expect(unknownOpt.stderr).toMatch(/Did you mean --disasm\?/);

    const conflictErr = runCli(["-e", "+", "file.b"]);
    expect(conflictErr.status).toBe(2);

    const tapeOrderErr = runCli(["-e", "+", "--tape-size", "100", "--max-tape-size", "50"]);
    expect(tapeOrderErr.status).toBe(2);

    const missingFileErr = runCli(["nonexistent-file.bf"]);
    expect(missingFileErr.status).toBe(1);
  });

  it("fixtures compile and self-checking programs pass", () => {
    const fixturesDir = new URL("../fixtures/", import.meta.url);
    for (const file of readdirSync(fixturesDir)) {
      const src = readFileSync(new URL(file, fixturesDir), "utf8");
      const prog = compile(src);
      expect(prog.length).toBeGreaterThanOrEqual(0);
    }

    const helloSrc = readFileSync(new URL("hello.b", fixturesDir), "utf8");
    expect(runProgram(helloSrc, { input: "h" }).output).toBe("Hello World\n");
  });
});

import { matchSlashCommand, type SlashCommand, slashCommandName } from "@openbot/contracts/slash-commands";
import { expect, it } from "vitest";

const echo: SlashCommand<{ agentId: string; serverId: string }> = {
  name: "echo",
  run: () => {},
};

it("reads a standalone lowercase command name after trimming whitespace", () => {
  expect(slashCommandName("/echo")).toBe("echo");
  expect(slashCommandName("  /echo\t")).toBe("echo");
  expect(slashCommandName("/echo-2")).toBe("echo-2");
  expect(slashCommandName("/e_cho")).toBe("e_cho");
});

it("rejects text that is not a standalone lowercase command", () => {
  expect(slashCommandName("echo")).toBeNull();
  expect(slashCommandName("/Echo")).toBeNull();
  expect(slashCommandName("/echo now")).toBeNull();
  expect(slashCommandName("/echo now\n")).toBeNull();
  expect(slashCommandName("hi /echo")).toBeNull();
  expect(slashCommandName("/")).toBeNull();
  expect(slashCommandName("")).toBeNull();
  expect(slashCommandName("/echo!")).toBeNull();
});

it("matches a registered command by name", () => {
  expect(matchSlashCommand([echo], "/echo")?.name).toBe("echo");
  expect(matchSlashCommand([echo], " /echo ")?.name).toBe("echo");
  expect(matchSlashCommand([echo], "/echo now")).toBeNull();
  expect(matchSlashCommand([echo], " /ECHO ")).toBeNull();
  expect(matchSlashCommand([echo], "/other")).toBeNull();
});

it("passes unknown commands through with an empty registry", () => {
  expect(matchSlashCommand([], "/echo")).toBeNull();
  expect(matchSlashCommand([], "hello")).toBeNull();
});

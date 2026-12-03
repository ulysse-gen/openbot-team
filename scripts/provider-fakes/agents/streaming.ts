import { connect } from "node:net";
import { serveFakeAcpAgent } from "../acp-agent";

serveFakeAcpAgent({
  initialize: (request, peer) => peer.reply(request, { protocolVersion: 1, agentCapabilities: {} }),
  "session/new": (request, peer) =>
    peer.reply(request, {
      sessionId: "streaming-session",
      models: { currentModelId: "fake", availableModels: [{ modelId: "fake", name: "Fake" }] },
    }),
  "session/prompt": (request, peer) => {
    const socket = connect(process.env.FAKE_STREAM_SOCKET ?? "");
    let input = "";
    const delayed: { kind: "text" | "reasoning"; text: string }[] = [];
    const emit = (chunk: { kind: "text" | "reasoning"; text: string }) =>
      peer.update(request.params.sessionId, {
        sessionUpdate: chunk.kind === "text" ? "agent_message_chunk" : "agent_thought_chunk",
        content: { type: "text", text: chunk.text },
      });
    socket.on("connect", () => socket.write(`${process.pid}\n`));
    socket.on("data", (data) => {
      input += data.toString();
      for (let index = input.indexOf("\n"); index >= 0; index = input.indexOf("\n")) {
        const line = input.slice(0, index);
        input = input.slice(index + 1);
        const command: { kind: "text" | "reasoning" | "complete"; text?: string } = JSON.parse(line);
        if (command.kind === "complete") {
          for (const chunk of delayed) emit(chunk);
          peer.reply(request, { stopReason: "end_turn" });
          socket.end();
        } else {
          const chunk = { kind: command.kind, text: command.text ?? "" };
          if (process.env.FAKE_STREAM_DELAY === "1") delayed.push(chunk);
          else emit(chunk);
          socket.write("accepted\n");
        }
      }
    });
  },
});

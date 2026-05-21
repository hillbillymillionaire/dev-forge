import readline from "node:readline";
console.log("Mock Agent online. Ask me anything to test the stream.");
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
rl.on("line", (line) => { const text = line.trim(); if (!text) return; setTimeout(() => { console.log(`I received: ${text}`); console.log("This placeholder proves the session stream works. Swap to Codex, Claude, Hermes, or OpenClaw when those CLIs are installed."); }, 250); });

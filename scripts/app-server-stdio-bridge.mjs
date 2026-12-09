#!/usr/bin/env node

import readline from 'node:readline';
import WebSocket from 'ws';

const url = process.env.CODEX_APP_SERVER_URL?.trim() || 'ws://127.0.0.1:3020';
const socket = new WebSocket(url);
const queued = [];
let inputClosed = false;
let socketError = null;

const input = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

input.on('line', (line) => {
  if (!line.trim()) return;
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(line);
    return;
  }
  queued.push(line);
});

input.on('close', () => {
  inputClosed = true;
  if (socket.readyState === WebSocket.OPEN) socket.close();
  if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
});

socket.on('open', () => {
  for (const line of queued.splice(0)) socket.send(line);
  if (inputClosed) socket.close();
});

socket.on('message', (data) => {
  process.stdout.write(`${String(data)}\n`);
});

socket.on('error', (error) => {
  socketError = error;
  process.stderr.write(`shared app-server connection failed: ${error.message}\n`);
});

socket.on('close', () => {
  if (!inputClosed) process.stdin.pause();
  process.exitCode = socketError ? 1 : 0;
});

function close() {
  inputClosed = true;
  input.close();
  if (socket.readyState === WebSocket.OPEN) socket.close();
  if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
}

process.on('SIGINT', close);
process.on('SIGTERM', close);

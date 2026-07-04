'use strict';

/**
 * Tiny console logger with timestamps + levels + colors.
 * Keeps the app dependency-free for logging while staying readable.
 */

const COLORS = {
  reset: '\x1b[0m',
  gray: '\x1b[90m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
};

function ts() {
  return new Date().toISOString();
}

function fmt(color, level, args) {
  const prefix = `${COLORS.gray}[${ts()}]${COLORS.reset} ${color}${level}${COLORS.reset}`;
  return [prefix, ...args];
}

const logger = {
  info: (...a) => console.log(...fmt(COLORS.cyan, 'INFO ', a)),
  ok: (...a) => console.log(...fmt(COLORS.green, 'OK   ', a)),
  warn: (...a) => console.warn(...fmt(COLORS.yellow, 'WARN ', a)),
  error: (...a) => console.error(...fmt(COLORS.red, 'ERROR', a)),
  debug: (...a) => console.log(...fmt(COLORS.blue, 'DEBUG', a)),
};

module.exports = logger;

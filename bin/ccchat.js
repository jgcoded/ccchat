#!/usr/bin/env node
import { main } from '../cli/ccchat.js';

main().then((code) => {
  if (typeof code === 'number') process.exitCode = code;
});

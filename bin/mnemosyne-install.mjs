#!/usr/bin/env node
// mnemosyne install: one command for a program's own instance (mnemosyne#101
// mn-06, covers mnemosyne#100). See src/install-instance.mjs and SERVICE.md.
import { main } from "../src/install-instance.mjs";

process.exitCode = main(process.argv.slice(2));

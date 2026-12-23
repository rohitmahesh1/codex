#!/usr/bin/env node
import { patchExtension } from '../src/extension-edit-patch.mjs';

const [action, directory] = process.argv.slice(2);
if (!directory) {
  console.error('Usage: node harness/bin/patch-extension.mjs check|apply|restore EXTENSION_DIRECTORY');
  process.exitCode = 1;
} else {
  try { console.log(JSON.stringify(await patchExtension(directory, action), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

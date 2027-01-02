import { fileURLToPath } from 'node:url';
import { checkPublicDefault } from './fixtures/public-default.mjs';
await checkPublicDefault(fileURLToPath(new URL('../bin/mnemosyne', import.meta.url)));
console.log('PASS public default: no flags, non-Git save, recall, and restart persistence');

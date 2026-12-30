import { build } from '../testnet/build.mjs'
if (process.argv.length !== 2) throw new Error('Build the dedicated testnet extension without options.')
await build('extension')

import { fileURLToPath } from 'node:url'
import { build } from '../build.mjs'
if (process.argv.length !== 2) throw new Error('Operator build does not accept additional arguments.')
process.chdir(fileURLToPath(new URL('../../../', import.meta.url)))
await build('operator')

// Node 测试运行钩子：让 Node 的 ESM 解析器接受源码里的无扩展名相对导入与 @/ 别名，
// 业务代码仍保持与 Vite 构建一致的导入写法，不引入额外运行时依赖。
import { fileURLToPath, pathToFileURL } from 'node:url'
import { existsSync } from 'node:fs'
import { dirname, resolve as resolvePath } from 'node:path'

const SRC_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '../src')

function tryFile(path) {
  if (existsSync(path)) return path
  if (existsSync(`${path}.ts`)) return `${path}.ts`
  if (existsSync(`${path}.js`)) return `${path}.js`
  if (existsSync(resolvePath(path, 'index.ts'))) return resolvePath(path, 'index.ts')
  return null
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@/')) {
    const hit = tryFile(resolvePath(SRC_ROOT, specifier.slice(2)))
    if (hit) return nextResolve(pathToFileURL(hit).href, context)
  }
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-zA-Z0-9]+$/.test(specifier)) {
    const parentPath = fileURLToPath(context.parentURL)
    const hit = tryFile(resolvePath(dirname(parentPath), specifier))
    if (hit) return nextResolve(pathToFileURL(hit).href, context)
  }
  return nextResolve(specifier, context)
}

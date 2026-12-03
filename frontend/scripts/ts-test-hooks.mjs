// 测试入口钩子：先注册解析钩子，再由 Node 测试运行器加载 .ts 用例（类型自动剥离）。
import { register } from 'node:module'

register(new URL('./ts-resolve-hook.mjs', import.meta.url), import.meta.url)

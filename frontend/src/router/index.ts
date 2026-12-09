import { reactive } from 'vue'

// 轻量路由：直接用 History API 维护当前路径。
// 各模块页面结构相同，无需引入完整路由库，首屏脚本因此明显更小。
export const routerState = reactive({
  path: typeof window === 'undefined' ? '/' : window.location.pathname,
})

export function navigate(path: string): void {
  if (path === routerState.path) return
  window.history.pushState(null, '', path)
  routerState.path = path
}

if (typeof window !== 'undefined') {
  window.addEventListener('popstate', () => {
    routerState.path = window.location.pathname
  })
}

/// <reference types="vite/client" />
import type { RoarApi } from '@shared/ipc'

declare global {
  interface Window {
    roar: RoarApi
  }
}

export {}

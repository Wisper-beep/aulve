/// <reference types="vite/client" />
import type { AulveApi } from '../../shared/api';

declare global {
  interface Window {
    aulve: AulveApi;
  }
}

export {};

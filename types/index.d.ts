// The $.state values muxue-meter keeps for a session (they survive a hot reload).

export type MuxueMeterTps = { value: number; model: string }

declare module 'claude-code' {
  interface PluginState {
    'muxue-meter': {
      view: 'hidden' | 'brief' | 'full'
      editingName: boolean
      tps: MuxueMeterTps | null
      tab: 'usage' | 'quota' | 'models' | 'daily'
      // The transcript's latest atis-latch value ('' when empty), null before one is read.
      atis: string | null
    }
  }
}

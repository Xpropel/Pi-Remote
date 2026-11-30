export type QrCoreEccLevel = "L" | "M" | "Q" | "H"

export interface QrCoreInstance {
  addData(data: string, mode?: string): void
  make(): void
  getModuleCount(): number
  isDark(row: number, col: number): boolean
}

export interface QrCoreFactory {
  (typeNumber: number, errorCorrectionLevel: QrCoreEccLevel): QrCoreInstance
  stringToBytes: (text: string) => number[]
}

declare const qrcodeFactory: QrCoreFactory
export default qrcodeFactory

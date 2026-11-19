import { TextDecoder } from 'node:util'

/**
 * cmd.exe started without a console (as every hidden child process is) writes
 * the output of its built-in commands in the system OEM code page and ignores
 * `chcp`, while the programs it runs (git, node, python…) usually write UTF-8.
 * Output is therefore decoded line by line: UTF-8 where the line is valid
 * UTF-8, the OEM code page otherwise.
 */

/** OEM code pages WHATWG TextDecoder knows by another name. */
const WHATWG_LABELS: Record<number, string> = {
  866: 'ibm866',
  874: 'windows-874',
  932: 'shift_jis',
  936: 'gbk',
  949: 'euc-kr',
  950: 'big5',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  1258: 'windows-1258',
  65001: 'utf-8'
}

/** Bytes 0x80–0xFF of the DOS code pages TextDecoder lacks; the defaults of US and Western European Windows. */
const DOS_TABLES: Record<number, string> = {
  437: 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ',
  850: 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´­±‗¾¶§÷¸°¨·¹³²■ '
}

export type ByteDecoder = (bytes: Buffer) => string

export function codePageDecoder(codePage: number): ByteDecoder {
  const table = DOS_TABLES[codePage]
  if (table) {
    return (bytes) => {
      let text = ''
      for (const byte of bytes) text += byte < 0x80 ? String.fromCharCode(byte) : table[byte - 0x80]!
      return text
    }
  }
  const label = WHATWG_LABELS[codePage]
  let decoder: TextDecoder
  try {
    decoder = new TextDecoder(label ?? 'windows-1252')
  } catch {
    decoder = new TextDecoder('windows-1252')
  }
  return (bytes) => decoder.decode(bytes)
}

/** UTF-8 line by line, falling back to `fallback` for lines that are not valid UTF-8. */
export function mixedDecoder(fallback: ByteDecoder): ByteDecoder {
  const strict = new TextDecoder('utf-8', { fatal: true })
  return (bytes) => {
    let text = ''
    let start = 0
    while (start < bytes.length) {
      const newline = bytes.indexOf(0x0a, start)
      const end = newline === -1 ? bytes.length : newline + 1
      const line = bytes.subarray(start, end)
      try {
        text += strict.decode(line)
      } catch {
        text += fallback(line)
      }
      start = end
    }
    return text
  }
}

export const utf8Decoder: ByteDecoder = (bytes) => bytes.toString('utf8')

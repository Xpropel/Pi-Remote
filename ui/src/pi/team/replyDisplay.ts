import { REPLY_SECTION_THRESHOLD } from "@/components/pi/conversation/replySections"

// Long replies already defer individual Markdown sections. Keep short text,
// code controls, file citations and links immediately available to the keyboard.
export function canDeferReply(text: string) {
  return text.length >= 512 && text.length <= REPLY_SECTION_THRESHOLD && text.includes("\n") &&
    !/[\x60<@/\\]|\[|\.[a-z]|^ {0,3}~{3,}|^(?: {4}|\t)/im.test(text)
}

// 任务输出和应用诊断都可能含第三方命令行输出。含认证字段的整行隐藏，链接中的签名也不保留。
export function redactLog(value: string): string {
  return String(value)
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/^.*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|insttoken|(?:access[_-]?|refresh[_-]?)?token|password|secret|headers?)\s*["']?\s*[:=].*$/gim, '[敏感字段已隐藏]')
    .replace(/https?:\/\/[^\s<>"']+/gi, '[URL已隐藏]')
    .replace(/([?&](?:key|HMAC|SrcAppSID)=)[^&\s<>"']+/gi, '$1[已隐藏]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,"'}]+/gi, '[认证已隐藏]')
    .replace(/\b(?:sk-[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[密钥已隐藏]');
}

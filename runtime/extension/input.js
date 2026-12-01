// Permit trailing commas only outside JSON strings. Keep all business text,
// including escaped quotes/backslashes and punctuation, byte-for-byte intact.
export function parseTaskInput(text) {
  let normalized='', quoted=false, escaped=false;
  for(let i=0;i<text.length;i++) {
    const char=text[i];
    if(quoted) {
      normalized+=char;
      if(escaped)escaped=false;
      else if(char==='\\')escaped=true;
      else if(char==='"')quoted=false;
    } else {
      if(char==='"')quoted=true;
      if(char===',') {
        let j=i+1;while(/[\t\r\n ]/.test(text[j]??'x'))j++;
        const previous=normalized.trimEnd().at(-1);
        if((text[j]==='}'||text[j]===']')&&previous&&!['[','{',',',':'].includes(previous))continue;
      }
      normalized+=char;
    }
  }
  return JSON.parse(normalized);
}

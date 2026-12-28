import {createHash} from 'node:crypto';
import {crc32,gunzipSync,inflateRawSync} from 'node:zlib';
import {replaceInJson} from './json-layout.mjs';

// One content policy for admission and every worker-visible text path.
// Known-prefix families match even glued to a word character; the generic shapes keep a leading word boundary.
// Token families, then URL userinfo (a password in a URL), which skips local hosts. Output masks every such URL.
// Admission refuses one only when its host can be a real service: RFC 2606 and RFC 6761 reserved names
// (*.test, *.example, *.invalid, *.localhost) are fixtures, so a test that writes one is not refused. The reserved
// name must end the host (a path, port, query, quote or the end follows) and no later @ may follow before a space, path,
// query or fragment; tabs and line breaks do not end the search, as URL parsers drop them. So u:p@x.test@real.host is refused.
// SendGrid and Hugging Face keys have a known length (hf_ is published with 34 characters; 30 to 40 count), so a name such
// as msg.id or hf_hub_download is none.
const tokenFamilies=/(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[A-Z0-9]{16}|\bsk-[A-Za-z0-9_-]{24,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|(?:xoxe\.)?(?:xox[abposr]|xapp)-[A-Za-z0-9-]{10,}|xoxe-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{35}|whsec_[A-Za-z0-9+/=_-]{8,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|(?:https:\/\/)?hooks\.slack\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}|\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|GOCSPX-[A-Za-z0-9_-]{20,}|\bya29\.[A-Za-z0-9_-]{20,}|\b1\/\/[A-Za-z0-9_-]{30,}|\b\d{8,10}:[A-Za-z0-9_-]{35}|\b[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27})\b|(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])|hf_[A-Za-z0-9]{30,40}(?![A-Za-z0-9_])/i;
// The sign that begins a changed line of a patch (+ or -) is not part of the address, so an address right after it counts.
const passwordUrl=/(?:(?<![a-z0-9+.-])|(?<=(?:^|\n)[+-]))\b[a-z][a-z0-9+.-]*:\/\/[^\s:@\/]+:[^\s@\/]+@(?!(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|db|postgres|mysql|redis|mongo|example\.(?:com|org|net)|host\.docker\.internal)(?:[-_][a-z0-9_-]*)?\.?(?=$|[\/:?#\s"'`)\]>,;])(?![^ \/?#]*@))[^\s\/](?:(?!(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,29}:\/\/)[^\s\/]|(?<=:)\/\/[^\s:@\/]*:[^\s@\/]+@)*/i;
const refusablePasswordUrl=/(?:(?<![a-z0-9+.-])|(?<=(?:^|\n)[+-]))\b[a-z][a-z0-9+.-]*:\/\/[^\s:@\/]+:[^\s@\/]+@(?!(?:(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|db|postgres|mysql|redis|mongo|example\.(?:com|org|net)|host\.docker\.internal)(?:[-_][a-z0-9_-]*)?\.?(?=$|[\/:?#\s"'`)\]>,;])|(?:[a-z0-9-]+\.)+(?:test|example|invalid|localhost)\.?(?=$|[\/:?#\s"'`)\]>,;]))(?![^ \/?#]*@))[^\s\/]+/i;
// A token in a known format that says itself that it is made up, as guides write it (EXAMPLE, sample, placeholder). The word has to
// be part of the token: one that is complete without the word is a real token with a note. Only a refusal asks this. What a worker reads still has every such text hidden.
const saysExample=/example|sample|synthetic|placeholder/gi;
const everyTokenFamily=new RegExp(tokenFamilies.source,'gi');
const hasRealToken=text=>{for(const [token] of text.matchAll(everyTokenFamily)) {const rest=token.replace(saysExample,'');if(rest===token||tokenFamilies.test(rest)) return true;}return false;};
const tokenContent=new RegExp(`${tokenFamilies.source}|${passwordUrl.source}`,'i');

function dashEnd(input,start) {
  let end=start+1;
  while(input[end]==='-') end++;
  return end;
}

// Keep a source span for every normalized code unit: compatibility characters
// may expand, and ignored characters must still be covered by a mask.
function normalizedKeyMarkers(input) {
  const normalize=text=>text.replace(/\\u00([0-7][0-9a-f])/gi,(_match,hex)=>String.fromCharCode(parseInt(hex,16))).normalize('NFKC').toUpperCase().replace(/[\p{Default_Ignorable_Code_Point}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu,'').replace(/\u0399/g,'I').replace(/[\p{Dash}\u02d7\u2043\u2796]/gu,'-');
  const chunks=[],starts=[],ends=[];
  let marks=0,rawMarks=0,lineStart=0,lineChunks=[],sourceStarts=[],sourceEnds=[],segmenter;
  const finishLine=lineEnd=>{
    const source=input.slice(lineStart,lineEnd),line=normalize(source);
    let exact=lineChunks.join('')===line;
    if(!exact) {
      segmenter??=new Intl.Segmenter('und',{granularity:'grapheme'});
      const pieces=[],segmentStarts=[],segmentEnds=[];
      for(const part of segmenter.segment(source)) {
        const piece=normalize(part.segment);
        pieces.push(piece);
        for(let i=0;i<piece.length;i++) {segmentStarts.push(lineStart+part.index);segmentEnds.push(lineStart+part.index+part.segment.length);}
      }
      if(pieces.join('')===line) {sourceStarts=segmentStarts;sourceEnds=segmentEnds;exact=true;}
    }
    chunks.push(line);
    for(let i=0;i<line.length;i++) {
      starts.push(exact?sourceStarts[i]:lineStart);
      ends.push(exact?sourceEnds[i]:lineEnd);
    }
    lineChunks=[];sourceStarts=[];sourceEnds=[];
  };
  // ASCII text without escapes already has identity source offsets. Normalize
  // the whole string once instead of invoking Unicode operations for each byte.
  if(/^[\t\r\n\x20-\x7e]*$/.test(input)&&!input.includes('\\')) {
    chunks.push(input.toUpperCase());
    for(let i=0;i<input.length;i++) {starts.push(i);ends.push(i+1);}
  } else {
    for(let offset=0;offset<input.length;) {
      const escape=input[offset]==='\\'?/^\\u00[0-7][0-9a-f]/i.exec(input.slice(offset,offset+6)):null;
      const char=escape?String.fromCharCode(parseInt(escape[0].slice(2),16)):String.fromCodePoint(input.codePointAt(offset));
      const end=offset+(escape?6:char.length);
      const escapedBreak=char==='\\'&&/[nN]/.test(input[offset+1]??'')?2:
        char==='\\'&&/[rR]/.test(input[offset+1]??'')&&input[offset+2]==='\\'&&/[nN]/.test(input[offset+3]??'')?4:0;
      if(escapedBreak) {
        finishLine(offset);
        for(let i=0;i<escapedBreak;i++) {chunks.push(normalize(input[offset+i]));starts.push(offset+i);ends.push(offset+i+1);}
        offset+=escapedBreak;lineStart=offset;marks=0;rawMarks=0;continue;
      }
      if(char==='\n') {
        finishLine(offset);chunks.push(char);starts.push(offset);ends.push(end);
        lineStart=end;marks=0;rawMarks=0;offset=end;continue;
      }
      if(/\p{M}/u.test(char)) rawMarks++;
      else if(!/\p{Default_Ignorable_Code_Point}/u.test(char)) rawMarks=0;
      if(rawMarks>64) return [{kind:'OVERFLOW',start:0,end:input.length}];
      // Count NFKC marks before case folding can turn one into a letter.
      for(const unit of char.normalize('NFKC')) {
        if(/\p{Default_Ignorable_Code_Point}/u.test(unit)) continue;
        marks=/\p{M}/u.test(unit)?marks+1:0;
        if(marks>64) return [{kind:'OVERFLOW',start:0,end:input.length}];
      }
      const normalized=normalize(char);
      lineChunks.push(normalized);
      for(let i=0;i<normalized.length;i++) {sourceStarts.push(offset);sourceEnds.push(end);}
      offset=end;
    }
    finishLine(input.length);
  }
  let text=chunks.join('');
  // Join line folds only inside marker words, retaining original source offsets.
  const fold=String.raw`(?:\r?\n|\\R\\N|\\N)`;
  const words=['BEGIN','END','PRIVATE','KEY'];
  const patterns=words.flatMap(word=>Array.from({length:word.length-1},(_,required)=>
    [...word].map((char,i)=>i===0?char:`${fold}${i-1===required?'+':'*'}${char}`).join('')));
  const removed=[];
  for(const hit of text.matchAll(new RegExp(patterns.join('|'),'g'))) {
    for(const part of hit[0].matchAll(new RegExp(fold,'g'))) removed.push([hit.index+part.index,part[0].length]);
  }
  if(removed.length) {
    const parts=[];let cursor=0,write=0;
    for(const [start,length] of removed) {
      parts.push(text.slice(cursor,start));
      for(let i=cursor;i<start;i++) {starts[write]=starts[i];ends[write++]=ends[i];}
      cursor=start+length;
    }
    parts.push(text.slice(cursor));
    for(let i=cursor;i<text.length;i++) {starts[write]=starts[i];ends[write++]=ends[i];}
    starts.length=write;ends.length=write;text=parts.join('');
  }
  const sep=String.raw`(?:[\s:/_\-]|\\[RN])`;
  const header=new RegExp(String.raw`(BEGIN|END)(?:[\s:/\-]|\\[RN]){0,3}(?:(?:SSH2${sep}+ENCRYPTED|RSA|DSA|EC|OPENSSH|ENCRYPTED|PGP|ED25519|SSH2)${sep}+)?PRIVATE${sep}*KEY(?:[ \t]+BLOCK)?`,'g');
  const label=new RegExp(String.raw`\bPRIVATE(?:[\s_\-]|\\[RN])*KEY\b`,'g');
  const styleAt=position=>{
    let start=position;
    while(start>0&&(text[start-1]===' '||text[start-1]==='\t')) start--;
    const end=start;
    while(start>0&&text[start-1]==='-') start--;
    if(start===end) return '';
    const style=input.slice(starts[start],ends[end-1]);
    return /^[-\u2010-\u2015\u2212]+$/u.test(style)?style:null;
  };
  let controls=[];
  const labelEnd=/[ \t\-"'*]*(?=\r?\n|\\R\\N|\\N|$)/y;
  for(const match of text.matchAll(header)) {
    const start=match.index;let end=start+match[0].length;
    const style=styleAt(start);
    let left=start;
    while(left>0&&(text[left-1]===' '||text[left-1]==='\t')) left--;
    let dashStart=left;
    while(dashStart>0&&text[dashStart-1]==='-') dashStart--;
    let dashCount=left-dashStart;
    if(style==='') {
      // Soft hyphens are deleted by normalization but remain a dash-shaped opener.
      let before=starts[start]-1;
      while(before>=0&&(input[before]===' '||input[before]==='\t'||/\p{Default_Ignorable_Code_Point}/u.test(input[before]))) {
        if(input[before]==='\u00ad') dashCount++;
        before--;
      }
      if(!dashCount) continue;
    }
    const keyEnd=start+match[0].lastIndexOf('KEY')+3;
    if(!/^-+$/.test(style??'')&&/[A-Z0-9_]/.test(text[keyEnd]??'')) continue;
    const labelSeparators=match[0].slice(match[0].indexOf('PRIVATE')+7,match[0].lastIndexOf('KEY'));
    if(style===''&&/[:/]/.test(labelSeparators)) continue;
    while(text[end]==='-') end++;
    labelEnd.lastIndex=end;
    controls.push({kind:match[1],start:starts[start],end:ends[end-1],headerEnd:ends[start+match[0].length-1],style,dashCount,terminal:labelEnd.test(text),normalizedStart:start,normalizedEnd:start+match[0].length});
  }
  // Index line boundaries and body lines once; later labels advance monotonically.
  const lineStarts=[0],breaks=/\r\n|\n|\\R\\N|\\N/g;
  for(const hit of text.matchAll(breaks)) lineStarts.push(hit.index+hit[0].length);
  const bodyLines=[],armorBodyLines=[],strongArmorBodyLines=[];
  for(let i=0;i<lineStarts.length;i++) {
    const end=i+1<lineStarts.length?lineStarts[i+1]:text.length;
    const body=/^[ \t>]*(?:(?:#|\/\/)[ \t]*)?([A-Z0-9+/]{16,}={0,2})[ \t]*(?:\r?\n|\\R\\N|\\N|$)/.exec(text.slice(lineStarts[i],end));
    if(body) {
      armorBodyLines.push(i);
      // A bare 40/64-character hex string is a Git/SHA ID, not key evidence.
      if(!/^(?:[A-F0-9]{40}|[A-F0-9]{64})$/i.test(body[1])) strongArmorBodyLines.push(i);
      if(body[1].length>=40&&!/^[A-F0-9]+$/.test(body[1])) bodyLines.push(i);
    }
  }
  let controlLine=0,armorBody=0,strongBody=0;
  controls=controls.filter(marker=>{
    while(controlLine+1<lineStarts.length&&lineStarts[controlLine+1]<=marker.normalizedEnd) controlLine++;
    while(armorBody<armorBodyLines.length&&armorBodyLines[armorBody]<=controlLine) armorBody++;
    while(strongBody<strongArmorBodyLines.length&&strongArmorBodyLines[strongBody]<=controlLine) strongBody++;
    // Only a label that ends its line (a canonical banner shape) may rely on a hex body.
    const lines=marker.terminal?armorBodyLines:strongArmorBodyLines,at=marker.terminal?armorBody:strongBody;
    const hasBody=at<lines.length&&lines[at]<=controlLine+2;
    return marker.kind!=='BEGIN'||((marker.dashCount>=3||hasBody)&&(/^-+$/.test(marker.style??'')||marker.terminal||hasBody));
  });
  const bodyMarkers=[];let line=0,labelLine=0,body=0,control=0;
  for(const match of text.matchAll(label)) {
    while(control<controls.length&&controls[control].normalizedEnd<=match.index) control++;
    if(control<controls.length&&controls[control].kind==='BEGIN'&&controls[control].normalizedStart<=match.index) continue;
    while(labelLine+1<lineStarts.length&&lineStarts[labelLine+1]<=match.index) labelLine++;
    if(!/^[ \t]*(?:(?:\/\/|[#*>"'])[ \t]*)*$/.test(text.slice(lineStarts[labelLine],match.index))) continue;
    labelEnd.lastIndex=match.index+match[0].length;
    if(!labelEnd.test(text)) continue;
    while(line+1<lineStarts.length&&lineStarts[line+1]<=match.index+match[0].length) line++;
    while(body<bodyLines.length&&bodyLines[body]<=line) body++;
    if(body<bodyLines.length&&bodyLines[body]<=line+2) bodyMarkers.push({kind:'BEGIN',start:starts[match.index],end:ends[match.index+match[0].length-1],style:null,normalizedStart:match.index});
  }
  const markers=[];let i=0,j=0;
  while(i<controls.length||j<bodyMarkers.length) {
    if(j===bodyMarkers.length||(i<controls.length&&controls[i].normalizedStart<=bodyMarkers[j].normalizedStart)) markers.push(controls[i++]);
    else markers.push(bodyMarkers[j++]);
  }
  return markers;
}
// Scan each control's label once, stopping at a closing dash line or the next
// control. Failed labels never retry the same suffix for every KEY candidate.
function* armorMarkers(input) {
  // These dashes occupy one UTF-16 code unit, so marker offsets still index
  // the original text that callers redact.
  const original=input;
  input=input.replace(/[\p{Dash}\u02d7\u2043\u2796]/gu,char=>char.length===1?'-':char);
  const control=/\s*(BEGIN|END)\b/iy;
  const controlAt=start=>{
    control.lastIndex=start;
    const match=control.exec(input);
    return match?{kind:match[1].toUpperCase(),end:control.lastIndex}:null;
  };
  // Discover openers independently so parsing one marker cannot hide another.
  const controls=[];
  for(let cursor=0;cursor<input.length;) {
    const start=input.indexOf('-',cursor);
    if(start<0) break;
    const end=dashEnd(input,start),kind=controlAt(end);
    if(kind&&(input[kind.end]==='-'||/\s/.test(input[kind.end]??''))) controls.push({start,leftEnd:end,kind});
    cursor=end;
  }
  const closing=(from,width,limit,substring)=>{
    let cursor=from,hasKey=false,first=null;
    const keyLabel=substring?/(?:KEY|PRIVATE)/i:/\b(?:KEY|PRIVATE)\b/i;
    while(cursor<limit) {
      const start=input.indexOf('-',cursor);
      if(start<0||start>=limit) break;
      const text=input.slice(cursor,start);
      hasKey ||= keyLabel.test(text);
      const end=dashEnd(input,start),right=end-start;
      if(hasKey) {
        const candidate={start,end,right};
        first??=candidate;
        if(right===width) return {close:candidate};
      }
      // Interior hyphens may belong to a label. Prefer equal delimiters, but
      // retain the first permissive close when the marker is malformed.
      if(end===input.length||input[end]==='\n'||input.startsWith('\r\n',end)) return {close:first};
      cursor=end;
    }
    // A recognizable key label may be cut off before its closing dashes.
    hasKey ||= keyLabel.test(input.slice(cursor,limit));
    return {close:first??(hasKey?{start:limit,end:limit,right:0}:null)};
  };
  // A key label whose line is followed by a base64 (or PEM header) body line,
  // across a real or a JSON-escaped line break. Searches resume monotonically,
  // and the last line verdict is reused, so a long line stays linear.
  const keyWord=/(?:KEY|PRIVATE)/gi,keyWordWhole=/\b(?:KEY|PRIVATE)\b/gi,lineBreak=/\r?\n|\\(?:r\\)?n/g,bodyLine=/(?:[ \t>]*(?:(?:Comment|Version):[^\r\n\\]*|Bag Attributes[^\r\n\\]*)?(?:\r?\n|\\(?:r\\)?n)){0,3}[ \t>]*(?:[A-Za-z0-9+\/]{16,}={0,2}[ \t]*(?:\\[rn]|[\r\n]|$)|(?:Proc-Type|DEK-Info):)/iy;
  // The strong variant rejects a bare 40/64-character hex line (a commit ID).
  const strongBodyLine=new RegExp(bodyLine.source.replace('[ \\t>]*(?:[A-Za-z0-9+','[ \\t>]*(?:(?![0-9a-f]{40}(?:[0-9a-f]{24})?={0,2}[ \\t]*(?:\\\\[rn]|[\\r\\n]|$))[A-Za-z0-9+'),'iy');
  if(strongBodyLine.source===bodyLine.source) throw new Error('strong body-line pattern not derived');
  const bodyVerdict=pattern=>{
    const states = [0, 1].map(() => ({ lastBreak: -1, lastVerdict: false, nextKey: null, exhausted: false }));
    return (from,substring)=>{
      const state = states[substring ? 1 : 0];
      const search=substring?keyWord:keyWordWhole;
      // Callers advance from left to right. Reuse a future hit (or EOF)
      // instead of searching the same suffix again for every marker.
      if(!state.exhausted&&(!state.nextKey||state.nextKey.index<from)) {
        search.lastIndex=from;
        state.nextKey=search.exec(input);
        state.exhausted=!state.nextKey;
      }
      const key=state.nextKey;
      if(!key) return false;
      if(key.index>state.lastBreak) {
        lineBreak.lastIndex=key.index;
        const hit=lineBreak.exec(input);
        state.lastBreak=hit?hit.index:Infinity;
        pattern.lastIndex=lineBreak.lastIndex;
        state.lastVerdict=!!hit&&pattern.test(input);
      }
      return state.lastVerdict;
    };
  };
  const bodyAfterKey=bodyVerdict(bodyLine),strongBodyAfterKey=bodyVerdict(strongBodyLine);
  for(let i=0;i<controls.length;i++) {
    const {start,leftEnd,kind}=controls[i],left=leftEnd-start;
    const style=original.slice(start,leftEnd),substring=/^-+$/.test(style);
    const limit=controls[i+1]?.start??input.length;
    let parsed;
    if(input[kind.end]==='-'&&kind.end<limit) {
      const end=dashEnd(input,kind.end);
      parsed={close:{start:kind.end,end,right:end-kind.end}};
    } else parsed=closing(kind.end,left,limit,substring);
    if(!parsed.close) continue;
    const {end,right}=parsed.close;
    const name=input.slice(kind.end,parsed.close.start).trim().replace(/\s+/g,' ').toUpperCase();
    if(!substring&&!/^(?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED|PGP|ED25519|SSH2(?:[ _-]+ENCRYPTED)?)[ _-]+)?PRIVATE[ _-]+KEY$/.test(name)&&!(/\b(?:KEY|PRIVATE)\b/.test(name)&&strongBodyAfterKey(kind.end,false))) continue;
    // Five or more dashes are an unmistakable delimiter. A shorter run is armor
    // when it stands alone (no glued word, equal closing run, bare label) or when
    // a key label is followed by a base64 body line, however the run is glued,
    // paired or punctuated. Hyphenated prose such as "front-end private API" and
    // markdown "- End one: ..." bullets are neither.
    if(left<5) {
      const bare=!/\w/.test(input[start-1]??'')&&right===left&&/^[\w\s\/+-]*$/.test(input.slice(kind.end,parsed.close.start));
      const keyLabel=substring?/(?:KEY|PRIVATE)/:/\b(?:KEY|PRIVATE)\b/;
      const canonical=/^(?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED|PGP|ED25519|SSH2(?:[ _-]+ENCRYPTED)?)[ _-]+)?PRIVATE[ _-]+KEY$/.test(name);
      const hasBody=substring||canonical?bodyAfterKey:strongBodyAfterKey;
      if(!bare&&!(keyLabel.test(name)&&hasBody(kind.end,substring))) continue;
    }
    if(substring?/(?:KEY|PRIVATE)/.test(name):/\b(?:KEY|PRIVATE)\b/.test(name)) yield {start,end,left,right,kind:kind.kind,name,style,closeStyle:original.slice(parsed.close.start,end)};
  }
}

// Original main-branch armor scanner, retained for main-parity.
// The rest of a line, and then a line that is one run of key characters.
const rowNext=/^[^\n]{0,120}\n[+\- \t]*[A-Za-z0-9+/=]{12,}[ \t]*\r?(?:\n|$)/;
function* legacyArmorMarkers(input) {
  const control=/\s*(BEGIN|END)\b/iy;
  const controlAt=start=>{
    control.lastIndex=start;
    const match=control.exec(input);
    return match?{kind:match[1].toUpperCase(),end:control.lastIndex}:null;
  };
  const closing=(from,width)=>{
    let cursor=from,hasKey=false,first=null;
    while(cursor<input.length) {
      const start=input.indexOf('-',cursor);
      if(start<0) break;
      const text=input.slice(cursor,start);
      hasKey ||= /KEY|PRIVATE/i.test(text);
      const end=dashEnd(input,start),right=end-start;
      if(hasKey) {
        const candidate={start,end,right};
        first??=candidate;
        if(right===width) return {close:candidate};
      }
      // Interior hyphens may belong to a label. Prefer equal delimiters, but
      // retain the first permissive close when the marker is malformed.
      if(end===input.length||input[end]==='\n'||input.startsWith('\r\n',end)||controlAt(end)) return {close:first,resume:start};
      cursor=end;
    }
    // A recognizable key label may be cut off before its closing dashes.
    hasKey ||= /KEY|PRIVATE/i.test(input.slice(cursor));
    return {close:first??(hasKey?{start:input.length,end:input.length,right:0}:null),resume:input.length};
  };
  // Where the next match stands. The places asked for only move forward, so the text is searched once.
  const next=(pattern,counts)=>{
    let at=-1;
    return from=>{
      while(at<from) {
        pattern.lastIndex=Math.max(from,pattern.lastIndex);
        const match=pattern.exec(input);
        if(!match) at=Infinity;
        else if(counts(match[0])) at=match.index;
      }
      return at;
    };
  };
  const keyText=next(/[A-Za-z0-9+/_=-]{32,}/g,run=>/\d/.test(run)&&/[A-Z]/.test(run)&&/[a-z]/.test(run));
  const hexKey=next(/(?<![0-9a-f])[0-9a-f]{64}/gi,()=>true);
  let cursor=0;
  while(cursor<input.length) {
    const start=input.indexOf('-',cursor);
    if(start<0) return;
    const leftEnd=dashEnd(input,start),left=leftEnd-start,kind=controlAt(leftEnd);
    if(!kind||!(input[kind.end]==='-'||/\s/.test(input[kind.end]??''))) {cursor=leftEnd;continue;}
    // One hyphen before "begin" or "end" is a joined word ("items-end"), a list item ("- Begin with the key", "-- Begin" where a
    // patch removes it) or a removed line of a patch, and opens no marker, unless a key's title comes next, the next line is one run of
    // key characters, a row of key text follows or a long hex key is on the line.
    const listed=left===2&&(start===0||input[start-1]==='\n')&&/\s/.test(input[leftEnd]??'');
    const phrase=(left===1||listed)&&input[kind.end]!=='-'&&!rowNext.test(input.slice(kind.end,kind.end+200)),after=input.slice(kind.end,kind.end+120);
    if(phrase&&!/^\s+(?:\S+\s+){0,4}private[\s_-]*key/i.test(after)&&!/^\s+(?:[A-Z0-9]+[\s_-]+){0,4}(?:KEY|PRIVATE)\b/.test(after)) {
      const limit=kind.end+4000,hex=hexKey(kind.end);
      if(keyText(kind.end)>=limit&&(hex>=limit||input.slice(kind.end,hex).includes('\n'))) {cursor=leftEnd;continue;}
    }
    let parsed;
    if(input[kind.end]==='-') {
      const end=dashEnd(input,kind.end);
      parsed={close:{start:kind.end,end,right:end-kind.end}};
    } else parsed=closing(kind.end,left);
    if(!parsed.close) {cursor=parsed.resume;continue;}
    const {end,right}=parsed.close;
    const name=input.slice(kind.end,parsed.close.start).trim().replace(/\s+/g,' ').toUpperCase();
    if(/KEY|PRIVATE/.test(name)) yield {start,end,left,right,kind:kind.kind,name};
    cursor=end;
  }
}

// Callers share a .test interface; neither detection path reintroduces the
// unbounded armor expression during admission or the final output pass.
export const privateKeyHeader=Object.freeze({test(value) {
  const input=String(value);
  for(const marker of normalizedKeyMarkers(input)) if(marker.kind==='BEGIN'||marker.kind==='OVERFLOW') return true;
  for(const marker of armorMarkers(input)) if(marker.kind==='BEGIN') return true;
  for(const marker of legacyArmorMarkers(input)) if(marker.kind==='BEGIN') return true;
  return false;
}});
export const secretContent=Object.freeze({test(value) {const text=String(value);return knownSecretRanges(text).length>0||privateKeyHeader.test(text)||hasRealToken(text)||refusablePasswordUrl.test(text);}});
// The rule secretContent matched, for a refusal that must say why without echoing the value.
export function secretContentRule(value) {
  const text=String(value);
  if(knownSecretRanges(text).length) return 'registered_credential';
  if(privateKeyHeader.test(text)||pemBodyRanges(text).next().done===false) return 'private_key_armor';
  if(hasRealToken(text)) return 'token_format';
  if(refusablePasswordUrl.test(text)) return 'password_url';
  return null;
}

// Intake refuses only known values and strong formats (armor, PEM bodies, token families, URL userinfo).
// Inspect actual string values: JSON serialization hides marker line breaks.
// Past the depth cap or on a cycle the value cannot be inspected, so fail closed.
const MAX_DEPTH=100;
export function hasSecretContent(value,depth=0,seen=new WeakSet()) {
  if(typeof value==='string') return secretContent.test(value)||pemBodyRanges(value).next().done===false;
  if(value&&typeof value==='object') {
    if(depth>MAX_DEPTH||seen.has(value)) return true;
    seen.add(value);
    const found=Object.entries(value).some(([key,item])=>secretContent.test(key)||hasSecretContent(item,depth+1,seen));
    seen.delete(value);
    return found;
  }
  return false;
}

// A PEM body with its BEGIN line cut off: two or more full-width (64 or 76)
// base64 lines followed by a short tail line, or base64 lines directly above
// an END ... KEY footer. Long unwrapped base64 and code are not matched.
export function* pemBodyRanges(text) {
  // A JSON-escaped newline (a literal backslash-n) also ends a line, so an escaped key body is found too.
  // Quoting around a line (a JSON string) is not part of the body: the line is the base64 run inside it. `=` is not a
  // delimiter here, because base64 padding ends a body.
  const lines=[...String(text).matchAll(/(?:(?!\\[rn])(?<!\\)[^\r\n\u2028\u2029])+/g)].map(m=>{
    const run=/^(.*?[\s"'`:,([{])??([A-Za-z0-9+/=]+)([\s"'`,)\]}]*(?:["'`]\s*:\s*[\w.+-]*[\s"'`,)\]}]*)?)$/s.exec(m[0]);
    if(!run) return {start:m.index,end:m.index+m[0].length,text:m[0].trim()};
    const start=m.index+(run[1]?.length??0);
    return {start,end:start+run[2].length,text:run[2]};
  });
  const b64=line=>line&&/^[A-Za-z0-9+/]+={0,2}$/.test(line.text)&&!/^[a-f0-9]+$/i.test(line.text);
  const full=line=>b64(line)&&(line.text.length===64||line.text.length===76);
  const footer=line=>line&&/^-*\s*END\b[^\r\n]*KEY/i.test(line.text);
  const covered=new Set();
  const emit=(from,to)=>{for(let i=from;i<=to;i++) covered.add(i);};
  for(let i=0;i<lines.length;) {
    if(!full(lines[i])) {i++;continue;}
    let j=i;
    while(full(lines[j+1])&&lines[j+1].text.length===lines[i].text.length) j++;
    if(j>i||footer(lines[j+1])) emit(i,j+(b64(lines[j+1])&&lines[j+1].text.length<lines[i].text.length?1:0));
    i=j+1;
  }
  for(let i=0;i<lines.length;i++) {
    if(!footer(lines[i+1])||!b64(lines[i])) continue;
    let k=i;
    while(b64(lines[k-1])) k--;
    emit(k,i);
  }
  for(const i of [...covered].sort((a,b)=>a-b)) yield {start:lines[i].start,end:lines[i].end};
}

// Each scanner produces ordered ranges. Keep their matching state independent:
// main's scanner closes by label and width; the newer scanner also tracks style.
function* markerMaskRanges(input,markers,legacy) {
  const lines=[],opens=new Map();
  let lineStart=0,lineEnd=input.indexOf('\n');
  const lineAt=position=>{
    while(lineEnd>=0&&lineEnd<position) {lineStart=lineEnd+1;lineEnd=input.indexOf('\n',lineStart);}
    return {start:lineStart,end:lineEnd<0?input.length:lineEnd};
  };
  for(const marker of markers) {
    const startLine=lineAt(marker.start),endLine=lineAt(marker.end);
    let bucket=lines.at(-1);
    if(bucket?.start!==startLine.start) {bucket={start:startLine.start,wholeEnd:0,ranges:[]};lines.push(bucket);}
    const matched=legacy?marker.left===marker.right:
      marker.left===marker.right&&marker.style===marker.closeStyle&&/^[-\u2010-\u2015\u2212]+$/u.test(marker.style);
    const key=matched?`${legacy?marker.left:marker.style}:${marker.name}`:null;
    if(marker.kind==='BEGIN') {
      const range={start:marker.start,end:input.length};bucket.ranges.push(range);
      if(key!==null) (opens.get(key)??opens.set(key,[]).get(key)).push(range);
    } else {
      const range=opens.get(key)?.pop();
      if(range) range.end=marker.end;
      else bucket.wholeEnd=Math.max(bucket.wholeEnd,endLine.end);
    }
  }
  for(const bucket of lines) {
    if(bucket.wholeEnd) yield {start:bucket.start,end:bucket.wholeEnd};
    yield* bucket.ranges;
  }
}

// Exposes the exact armor spans for parity checks without parsing masked text.
export function* armorMaskRanges(value,includeTokens=false) {
  const input=String(value),normalizedRanges=[],normalizedOpens=[];
  for(const marker of normalizedKeyMarkers(input)) {
    if(marker.kind==='OVERFLOW') {yield {start:0,end:input.length};return;}
    if(marker.kind==='BEGIN') {
      const range={start:marker.start,end:input.length,headerEnd:marker.headerEnd??marker.end,style:marker.style};
      normalizedRanges.push(range);normalizedOpens.push(range);
    } else {
      const range=normalizedOpens.at(-1);
      if(range&&range.style!==null&&range.style===marker.style&&marker.start>=range.headerEnd) {normalizedOpens.pop();range.end=marker.end;}
    }
  }
  const streams=[markerMaskRanges(input,armorMarkers(input),false),markerMaskRanges(input,legacyArmorMarkers(input),true),normalizedRanges[Symbol.iterator]()];
  if(includeTokens) streams.push((function*(){for(const match of input.matchAll(new RegExp(tokenContent.source,'gi'))) yield {start:match.index,end:match.index+match[0].length};})(),knownSecretRanges(input)[Symbol.iterator]());
  const heads=streams.map(stream=>stream.next());
  let pending;
  while(true) {
    let first=-1;
    for(let i=0;i<heads.length;i++) if(!heads[i].done&&(first<0||heads[i].value.start<heads[first].value.start)) first=i;
    if(first<0) break;
    const {start,end}=heads[first].value;
    heads[first]=streams[first].next();
    if(end<=start) continue;
    if(pending&&start<=pending.end) pending.end=Math.max(pending.end,end);
    else {if(pending) yield pending;pending={start,end};}
  }
  if(pending) yield pending;
}

export function redactSecrets(value) {
  let redacted=0;
  const input=String(value),chunks=[];let cursor=0;
  const ranges=[...armorMaskRanges(input,true),...pemBodyRanges(input)].sort((a,b)=>a.start-b.start);
  for(const {start,end} of ranges) {
    if(end<=cursor) continue;
    chunks.push(input.slice(cursor,Math.max(cursor,start)),'[redacted secret]'+input.slice(start,end).replace(/[^\n]/g,''));cursor=end;redacted++;
  }
  chunks.push(input.slice(cursor));
  return {text:chunks.join(''),redacted};
}

export function redactOutput(value,depth=0,seen=new WeakSet()) {
  if(typeof value==='string') return maskText(value);
  if(value&&typeof value==='object') {
    if(depth>MAX_DEPTH) return '[depth]';
    if(seen.has(value)) return '[circular]';
    seen.add(value);
    try {return redactContainer(value,depth,seen);} finally {seen.delete(value);}
  }
  return value;
}

function redactContainer(value,depth,seen) {
  if(Array.isArray(value)) {
    const entries=value.map((item,i)=>[i,redactOutput(item,depth+1,seen),false]);
    return splitSiblings(value,entries).map(([,clean])=>clean);
  }
  // Admission refuses a secret held in a property name, so the output pass
  // must not return one either. Masked names stay distinct so no value is lost.
  const names=new Set(),nextSuffix=new Map(),entries=[],raws=[];
  for(const [key,item] of Object.entries(value)) {
    const base=maskText(key);
    let name=base;
    let n=nextSuffix.get(base)??2;
    while(names.has(name)) name=`${base} (${n++})`;
    nextSuffix.set(base,n);
    names.add(name);
    raws.push(item);
    entries.push([name,isHandleOf(key,item,value.request_id)?item:redactEntry(value,key,item,depth,seen),false]);
  }
  return Object.fromEntries(splitSiblings(raws,entries).map(([name,clean])=>[name,clean]));
}

const MAX_TEXT = 16384;
// Field names. Exact identifier fields pass; a credential name is an exact key or a delimiter-bounded suffix.
// No substring rule: `code`, `encode`, `author`, `token_count` and `idempotency_key` are not credential names.
const correlationFields = new Set(['request_id', 'worker', 'call_id', 'claim_id', 'event_id', 'message_id', 'subscription_id']);
// The owner's own sentence about a job. It may end in "session" or "token", but the field after it is Dalan's own (a time, a
// digest, a state), never the value of that word. A secret inside the sentence, or in the field after it, is hidden on its own.
// The inbox lists the same sentence as the `reason` of a cancelled job.
const isCancelReason = (field, record) => field === 'cancelled_reason' || field === 'reason' && record.some(([name, value]) => name === 'status' && value === 'cancelled');
const safeStructuredFields = new Set(['request_id', 'worker', 'kind', 'count', 'status', 'call_id', 'subject', 'tool', 'at']);
const nonSecretKeyFields = new Set(['idempotency_key', 'cache_key', 'public_key', 'sort_key', 'dedupe_key', 'group_key', 'request_ids']);
const credentialKeys = new Set(['auth', 'authorization', 'proxy_authorization', 'cookie', 'cookies', 'set_cookie', 'credential', 'credentials',
  'password', 'passwd', 'pwd', 'pass', 'passphrase', 'passcode', 'secret', 'token', 'otp', 'jwt', 'bearer', 'session', 'refresh', 'signature',
  'apikey', 'code_verifier', 'auth_code', 'authorization_code']);
const credentialSuffix = /(?:^|_)(?:tokens?|secrets?|passwords?|passwd|api_?key|private_?key|access_?key|secret_?key|signing_?key|encryption_?key|credentials?|cookies?|auth_ident)$/;
// Short endings, as in DB_PASS, MYSQL_PWD, admin_pw and SECRET_KEY_BASE. A "pass" is also a step or an outcome (render_pass,
// tests_pass), and these words say so. Only the part after the last "." counts: result.pass is no DB_PASS.
// Joined names count too, as in PGPASSWORD and DBPASS. No ordinary word ends in "password" or "passwd"; those that end in
// "pass" (compass, bypass) are in the list, with or without a "_" before the "pass".
const shortSecretName = /[a-z0-9]_(?:pwd|pw)$|[a-z0-9]_?pass$|[a-z0-9]passw(?:or)?d$|(?:^|_)key_base$/;
const ordinaryPass = new RegExp(`(?:^|_)(?:${['com|encom|by|tres|over|under|sur|sub|ask|non|run|write|read',
  'first|second|third|fourth|last|next|prev|previous|one|two|three|four|single|multi|double|nth|num|number|per|max|min|total|this|each|every|any|all|both|no|by|to|is|not|if|did|does|must|should|can|will',
  'tests?|checks?|lint|build|suite|ci|quality|gate|initial|final|full|quick|fast|slow|dry|main|pre|post|warmup|cleanup|canary|worker|bridge|unconfirmed|partial',
  'render|renderer|shader|shadow|light|lighting|geometry|color|colour|depth|bloom|blur|effect|compute|forward|backward|low|high|band|optimi[sz]er|optimi[sz]ation|opt|compiler|llvm|mlir|module|function|loop|analysis|lowering|transform|rewrite|codegen'].join('|')})_?pass$`);
const isShortSecretName = key => {
  const name = fieldName(String(key).slice(String(key).lastIndexOf('.') + 1));
  return shortSecretName.test(name) && !ordinaryPass.test(name);
};
const fieldName = key => String(key).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[-.]/g, '_');
// The handle of a job that Dalan made: sg_ and a SHA-256 in 43 characters, of which the last can only be one of sixteen. It is an identifier, as a
// request_id is. By itself it is checked like any text, unless it is the hash of the job number beside it: then everything in it follows from
// what is shown anyway.
const isHandle = (key, value) => fieldName(key) === 'subagent_id' && typeof value === 'string' && /^sg_[\w-]{42}[AEIMQUYcgkosw048]$/.test(value);
const isHandleOf = (key, value, requestId) => isHandle(key, value) && typeof requestId === 'string' &&
  value === 'sg_' + createHash('sha256').update(requestId).digest('base64url');
const isSafeField = key => {
  const name = fieldName(key);
  return correlationFields.has(name) || safeStructuredFields.has(name) || nonSecretKeyFields.has(name);
};
// A field name that marks its value as a credential, whatever the value looks like.
export function isCredentialField(key) {
  const name = fieldName(key);
  return !isSafeField(key) && (credentialKeys.has(name) || credentialSuffix.test(name) || isShortSecretName(key));
}

// Values that are code or prose about a credential, not a credential: literals, numbers, placeholders, masks.
const placeholder = /^(?:|true|false|yes|no|on|off|null|undefined|none|nil|-?\d+(?:\.\d+)?|\[redacted.*|\$\{?[\w.]+\}?|\{\{[^{}]*\}\}|%\w|process\.env[\w.]*|<[^<>]*>|\.{3}|…|\*+|x+)$/i;
// A labelled value in free text needs 3 characters; a header value or a credential-named field is masked whatever its length.
const realValue = (raw, min = 3) => {
  const value = String(raw).trim().replace(/^(["'])([\s\S]*)\1$/, '$2').replace(/^(?:Bearer|Basic|Token)\s+/i, '').trim();
  return value.length >= min && !placeholder.test(value);
};
// A value under a credential-named field is explicit: no prose placeholder exemption applies, so a numeric password or
// one-time code is masked. Only an empty value or an existing mask passes.
const explicitValue = raw => { const value = String(raw).trim(); return value.length > 0 && !value.startsWith('[redacted'); };
const cookieAttributes = /^(?:path|domain|expires|max-age|samesite|secure|httponly|priority|partitioned)$/i;
const realCookie = raw => {
  const parts = String(raw).trim().replace(/^["']|["']\s*[}\]]*\s*$/g, '').split(';').map(part => part.trim()).filter(Boolean);
  return parts.some((part, i) => {
    const eq = part.indexOf('=');
    if (eq < 0) return i === 0 && realValue(part, 1);
    return !cookieAttributes.test(part.slice(0, eq).trim()) && realValue(part.slice(eq + 1), 1);
  });
};

// Known values: every credential the process holds, with the encoded forms it can appear in (GitHub runner, Buildkite,
// Jenkins). Raw values need at least 6 characters, derived forms 3; literals such as `true` are never registered.
const knownSecrets = new Set();
const registeredValues = new Set();
const registeredEncodedForms = new Set();
let knownPattern = null;
let artifactRuleEpoch = 0;
export const artifactSecretRuleEpoch = () => artifactRuleEpoch;
const base64At = (bytes, offset) => {
  const text = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64').replace(/=+$/, '');
  return text.slice(Math.ceil(offset * 8 / 6), Math.floor((offset + bytes.length) * 8 / 6));
};
export function registerSecret(value) {
  const raw = String(value ?? '');
  // Explicit registration has no placeholder exemption beyond literals that occur everywhere in text.
  if (raw.trim().length < 6 || /^(?:true|false|null|undefined)$/i.test(raw.trim())) return;
  const before = knownSecrets.size, encodedBefore = registeredEncodedForms.size;
  registeredValues.add(raw);
  const forms = [raw, ...raw.split(/\r?\n/).map(line => line.trim()).filter(line => line.length >= 6)];
  const bytes = Buffer.from(raw);
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0'));
  forms.push(hex.map(h => `%${h}`).join(''), hex.map(h => `%${h.toUpperCase()}`).join(''), encodeURIComponent(raw), JSON.stringify(raw).slice(1, -1), raw.replaceAll("'", `'\\''`), raw.replace(/[^\w@%+=:,./-]/g, '\\$&'));
  for (const offset of [0, 1, 2]) {
    const base64=base64At(bytes,offset);
    for(const encoded of [base64,base64.replaceAll('+','-').replaceAll('/','_')]) {
      forms.push(encoded);
      if(encoded.length>=6) registeredEncodedForms.add(encoded);
    }
  }
  for (const form of forms) if (form.length >= 3) knownSecrets.add(form);
  // A form that was known already can now count as an encoded one, which hides more around it.
  if (knownSecrets.size === before && registeredEncodedForms.size === encodedBefore) return;
  // Longest first, so an encoded form that contains a shorter one is masked whole.
  knownPattern = new RegExp([...knownSecrets].sort((a, b) => b.length - a.length).map(form => form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  artifactRuleEpoch++;
}
// A worker thread starts with its own module state; pass it these values so it masks and refuses the same secrets.
export const registeredSecrets = () => [...registeredValues];
function knownSecretRanges(input) {
  if (!knownPattern) return [];
  const ranges=[];
  let covered=0;
  const encodedChar=character=>character!==undefined&&/[A-Za-z0-9+/_=-]/.test(character);
  for(const match of input.matchAll(knownPattern)) {
    let start=match.index,end=start+match[0].length;
    if(end<=covered) continue;
    // A known encoded value identifies its surrounding field as sensitive.
    // Never retain a partial encoded value by masking only the matched core.
    if(registeredEncodedForms.has(match[0])) {
      while(start>0&&encodedChar(input[start-1])) start--;
      while(encodedChar(input[end])) end++;
      covered=end;
    }
    ranges.push({start,end});
  }
  return ranges;
}
// Credential-named environment values are known at load time (Buildkite `*_TOKEN`-style anchored names).
for (const [name, value] of Object.entries(process.env)) {
  if (/(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET)$/i.test(name)) registerSecret(value);
}

// Credential labels and headers in free text, matched by the same anchored field-name rule, plus the Bearer and Basic
// header shapes (Sentry Relay, GIT_TRACE_REDACT). A placeholder value is left alone.
const headerText = /((?:^|[^A-Za-z0-9_.-])(?:proxy-authorization|authorization|set-cookie|cookie))(["']?\s*:\s*)([^\r\n]*)/ig;
const labelText = /(^|[^A-Za-z0-9_.-])([A-Za-z][A-Za-z0-9_.-]*)(["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|<[^<>\n]*>|(?:Bearer|Basic|Token)\s+[^\s,;"'&]+|[^\s,;"'&]+)/g;
// The same in two steps for the second look, with a type or an escaped quote allowed between name and value.
const labelStart = /(^|[^A-Za-z0-9_.-])([A-Za-z][A-Za-z0-9_.-]*)(\\*["']?\s*(?::[ \t]*&?(?:string|str|bytes)(?:[ \t]*\|[ \t]*(?:null|undefined|None))?[ \t]*=[ \t]*(?=["'`])|[:=]\s*))/gi;
const labelValue = /\\+"[^"\n]*"|"[^"\n]*"|'[^'\n]*'|<[^<>\n]*>|(?:Bearer|Basic|Token)\s+[^\s,;"'&]+|[^\s,;"'&]+/y;
const headerName = /^(?:proxy-authorization|authorization|set-cookie|cookie)$/i;
const bearerText = /\b(Bearer\s+)(?!\[redacted)([A-Za-z0-9._~+/=-]{16,})/gi;
const basicText = /\b(Basic\s+)([A-Za-z0-9+/_-]{8,}={0,2})(?![A-Za-z0-9+/=])/g;
// "Basic authentication" is prose; a login is base64 of name:password, with or without padding, in either alphabet. Either
// part may be empty, and bytes that are no UTF-8 count, as in old Latin-1 passwords. Control characters are in no login,
// except the line end that `echo name:password | base64` adds. A few ordinary words decode to a colon too (Operations,
// Overview), so letters in the shape of plain words count only after a name such as Authorization or token, or after curl's option.
const loginBytes = /^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/;
const plainWords = /^[A-Z]?[a-z]+(?:[-_/][A-Z]?[a-z]+)*$/;
// Names that stand for a value in a guide: YOUR_TOKEN, base64-encoded-credentials, encodedCredentials.
const placeholderName = /^(?:(?:[A-Z]{2,}|[A-Z]?[a-z]{2,}|[Bb](?:ase)?64|B(?:ASE)?64)(?:[-_](?:[A-Z]{2,}|[A-Z]?[a-z]{2,}|[Bb](?:ase)?64|B(?:ASE)?64))+|[a-z]{3,}(?:[A-Z][a-z]{2,})+)$/;
const loginPlace = /(?:(?:auth[\w-]{0,30}|credentials?|token|login|password|secret)["'\\\]]{0,4}\s{0,9}(?:[:=]|=>|,)\s{0,9}["'`[\\]{0,4}|\s(?:-H|--header|-u|--user)[ =]?["'\\]{0,3})$/i;
const isBasicLogin = (value, before) => {
  const placed = loginPlace.test(before);
  // Some services take one opaque key here, without a name. After a name such as Authorization all but plain words can be one;
  // elsewhere a key mixes letters and digits, or its capitals follow no word.
  if (placed && !plainWords.test(value) && !placeholderName.test(value)) return true;
  if (value.length >= 12 && !placeholderName.test(value) && (mixed(value) || randomLetters(value))) return true;
  const decoded = Buffer.from(value, 'base64').toString('latin1');
  return decoded.includes(':') && loginBytes.test(decoded) && (!plainWords.test(value) || placed);
};
const basicLogin = match => isBasicLogin(match[2], match.input.slice(Math.max(0, match.index - 80), match.index));
// Source code names credentials without holding one: `const token = plainObject(body)`, `token: string`, `token: grant.token`.
// These shapes are not a secret value. A quoted or backquoted literal is none of them and stays masked, and so does
// everything in the `NAME=value` form of settings files and shell commands.
const typeWord = 'string|number|boolean|unknown|any|never|void|object|str|bytes|bool|int|null|undefined';
const codeWord = new RegExp(`^(?:${typeWord}|await|async|new|typeof|function|readonly)(?:\\[\\]|\\|(?:${typeWord})|[)\\]}>|?:])*$`);
const codeName = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*/;
const codeMember = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*\??\.([A-Za-z_$][\w$]*)[)\]}]*$/;
// Letters and digits in one run: may be a value. Each run is read once, so a long one costs no more than its length.
const mixed = run => /\d/.test(run) && /[A-Za-z]/.test(run);
const mixedRun = text => (text.match(/[\w+/=-]{6,}/g) ?? []).some(mixed) ||
  // The same in short groups, as in a1b2.c3d4.
  (text.match(/[\w.:~#@|]{6,}/g) ?? []).some(run => run.split(/[.:~#@|]/).filter(mixed).length > 1);
// Letters in the order of no name: a capital inside a word more than once in four letters, or twelve capitals in a row.
const randomLetters = text => (text.match(/[A-Za-z]{8,}/g) ?? []).some(run => /[A-Z]{12,}/.test(run) ||
  (run.match(/[a-z][A-Z]|[A-Z](?=[A-Z][a-z])/g) ?? []).length * 4 > run.length);
// A value inside brackets: a mixed run, a number of six digits or more, a very long word without a capital, hyphenated words,
// letters in no order, or a letter or digit straight after the closing bracket. Code puts spaces around a minus.
const bracketedValue = text => mixedRun(text) || /\d{6,}|[a-z]{16,}|[A-Za-z]-[A-Za-z]|[)\]}][\w$]|\d[^\w\s.,:;()[\]]+[A-Za-z]|[A-Za-z][&^*%#@~][\w]/.test(text) || randomLetters(text);
const expressionStart = /^(?:[({[!]|\/[(\[\\^])/;
// One word alone, as in `const password = swordfish;`, can be the value, unless an operator follows. A member such as
// `grant.value` is a name.
const plainName = /^(?:[A-Za-z_$]+(?:\??\.[A-Za-z_$]+)+|[A-Za-z_$]+(?=[)\]}]))[)\]}]*$/;
// No name in code: a very long word without a capital, or a word that another word follows (a passphrase without quotes).
const bareWords = (value, after) => /[a-z]{16,}/.test(value) || (/[A-Za-z]$/.test(value) && !/^[({[!]*(?:await|async|new|typeof|function|void|yield)$/.test(value) &&
  /^[ \t]+(?!(?:as|satisfies|in|of|instanceof)\b)[A-Za-z0-9]/.test(after));
const plainCall = /^[a-z][A-Za-z]{2,}(?:\??\.[A-Za-z_]+)*\((?:[A-Za-z_][A-Za-z_.]*)?[)\]}]*$/;
const declaration = /(?:^|[^\w$.])(?:const|let|var)\s+$/;
// `Bearer ${token}` in a template: a name only. A shell default, as in ${TOKEN:-value}, holds a value.
const templatedHeader = /^["'`]?(?:Bearer|Basic|Token)\s+\$\{[A-Za-z_$][\w$.]*\}["'`]?[\s,;)}\]]*$/i;
// The outcome of a check that is named "pass".
const outcome = /^["'`]?(?:fail(?:ed|ure)?|not-run|skip(?:ped)?|warn(?:ing)?)["'`]?[)\]}]*$/i;
function namesCredential(value, separator, before, after) {
  const declared = declaration.test(before);
  if (/^\\*["'`]/.test(value) || (!declared && /^["']?=$/.test(separator))) return false;
  if (codeWord.test(value)) return true;
  const callee = codeName.exec(value)?.[0];
  // After `name:` a value without quotes is usual, so only a plain call counts there, as in `token: readToken(body.token)`.
  if (callee && value[callee.length] === '(') return !bracketedValue(value.slice(callee.length)) && !bareWords(value.slice(callee.length), after) && !/^(?:&(?!&)|;)/.test(value.endsWith(')') ? '' : after) &&
    (declared || (plainCall.test(value) && !/[\d!@#$%^*~\\]/.test(/^\S*/.exec(after)[0]) && !bracketedValue(value) && (/\($|\)[)\]}]*$/.test(value) || /^[ \t]*[,"'`|?+]|^[ \t]+\S/.test(after))));
  const member = codeMember.exec(value);
  if (member && isCredentialField(member[1]) && !mixedRun(value)) return true;
  return declared && (value.startsWith('/') || !bareWords(value, after)) && ((expressionStart.test(value) && (value.startsWith('/') || !bracketedValue(value))) || plainName.test(value) ||
    (/^[A-Za-z_$]+$/.test(value) && /^(?:[ \t]+(?:as|satisfies)\s|\s+(?:[?|&=<>]|!=|\.[A-Za-z_$]))/.test(after)));
}
// OLD_PWD=$(pwd) and start_pwd="/srv/app" keep a folder.
const folder = (key, value) => /_pwd$/i.test(key) && /^["']?(?:\$\(pwd\)|~?\/[\w./-]*)["']?$/.test(value) && !mixedRun(value);
const isValue = (key, value) => !headerName.test(key) && isCredentialField(key) && realValue(value) && !folder(key, value);
// True when the value reads as code. The text on both sides of the match says whether it is a declaration or goes on.
// A block such as "auth:\n  password: ...": the value is the next name.
const nextName = value => isCredentialField(/^["']?([A-Za-z][\w.-]*)["']?:$/.exec(value)?.[1] ?? '');
const readsAsCode = (key, separator, value, before, after) => nextName(value) || (fieldName(key) === 'pass' && outcome.test(value)) || namesCredential(value, separator, before, after);
// A value on the line after its name is hidden without its line break, so the break is put back: every line keeps its number.
const lineBreaks = separator => separator.replace(/[^\n]/g, '');
// A second look for values the first search jumps over, because an ordinary label stands before the name: in
// "See:\npassword=..." the password line is the value of "See". It only adds to what is hidden. Inside a bracket, as in
// `{ options: { token: current } }`, the rest is code: only a quoted value or KEY=value counts there. Each value is read
// once, so a long text costs no more than its length.
function maskMissedLabels(text) {
  const label = new RegExp(labelStart.source, 'gi'), valueAt = at => { labelValue.lastIndex = at; return labelValue.exec(text)?.[0]; };
  let out = '', from = 0, read = 0, inner = 0;
  for (let m; (m = label.exec(text));) {
    const [match, prefix, key, separator] = m, at = m.index + match.length;
    // The last character of the separator can be the one before the next name.
    label.lastIndex = at - 1;
    if (!isCredentialField(key)) {
      if (at > read) { const value = valueAt(at) ?? ''; read = at + value.length; if (/^[({[]/.test(value)) inner = text.indexOf('\n', at) < 0 ? text.length : text.indexOf('\n', at); }
      continue;
    }
    const value = valueAt(at);
    if (value === undefined) continue;
    const end = at + value.length;
    if (!nextName(value)) label.lastIndex = Math.max(at - 1, end - 1);
    if (!isValue(key, value) || (m.index < inner && !/^\\*["'`]/.test(value) && separator !== '=') ||
      readsAsCode(key, separator, value, text.slice(Math.max(0, m.index - 12), m.index) + prefix, text.slice(end, end + 40))) continue;
    out += `${text.slice(from, m.index)}${prefix}${key}=[redacted secret]${lineBreaks(separator)}`;
    from = end;
  }
  return out + text.slice(from);
}
// Values that stand after a credential name in another form than `name: value`: after a flag, in a command, in quotes one
// step further on. These rules run on the result of all others and can only hide more. Every gap in a pattern has a
// limit. What stands at the end of a name or a value is looked up from the end: a pattern such as /[,.]+$/ starts again at
// every comma of a long row.
const lastPart = key => key.slice(Math.max(key.lastIndexOf('.'), key.lastIndexOf('$')) + 1).replace(/^_+/, '');
const withoutMarks = value => { let end = value.length; while (end > 0 && ',.;:)'.includes(value[end - 1])) end -= 1; return value.slice(0, end); };
const names = key => isCredentialField(key) || isCredentialField(lastPart(key));
// These names hold nothing but a secret. A "token", "session" or "pass" in code is often a word or a kind.
const secretName = key => names(key) && /(?:pass(?:word|wd|phrase|code)|[a-z0-9]_?pass|pwd|_pw|secret|(?:api|private|access|secret|signing|encryption)_?key|key_base)$/.test(fieldName(lastPart(key)));
// Flags with such a word that take no secret: a count, an identifier or a kind, a reference, an action (--rotate-token).
const plainFlag = /^(?:session|auth|refresh|signature)$|(?:tokens|secrets)$|^(?:no|with|without|reset|rotate|print|show|reject|ask|use|skip|require|allow|disable|enable|generate|create|list|delete|revoke)_/;
const commonWord = /^(?:an?|and|any|are|argument|as|ascii|at|base64(?:url)?|basic|be|before|bigint|binary|boolean|but|by|can|does|email|empty|error|field|flag|flags|for|from|function|given|has|hashed|hex|hidden|if|in|input|instead|into|invalid|is|it|its|literal|may|missing|must|not|nullable|number|object|of|on|only|option|optional|or|parameter|required|should|so|string|symbol|text|than|that|the|then|this|to|undefined|unless|unsupported|updates|use|used|uses|using|utf-?8|value|via|was|when|where|which|will|with|without)$/i;
// What is left of a value without the variables and templates in it. A "$" or "%" inside a word belongs to the word.
const literalPart = value => value.replace(/^(?:Bearer|Basic|Token)\s+|\$\{[^{}]*(?:\}|$)|(?<![^\s:/="'}>-])(?:\${1,2}\([^()]*(?:\)|$)|\$?\{{1,2}[^{}]*(?:\}{1,2}|$)|\$[A-Za-z_]\w*|<[^<>]*>|%\(\w+\)s|%[A-Za-z]\b)/g, '');
// What stands in for a value: a variable, a template, a file, a word such as TOKEN or your-password, a port, an ellipsis.
const standIn = value => /^\s|\s$|^[,+)\]].*[,+([]$|^--[a-z]|\[redacted|(?:\.{3}|…)\W{0,3}$|^(?:file|env|fd|id|type):|^(?:id|type)=|^\w+=\$/.test(value) || /^\d[\d.:]*(?:\/\w+)?$/.test(value) ||
  (/^(?:@|~?\/|\.{1,2}\/)[\w./@-]+$/.test(value) && !mixedRun(value)) || /^[\w./@~-]+\.(?:json|jsonl|txt|pem|key|env|ya?ml|toml|hex|crt)$/i.test(value) ||
  credentialKeys.has(fieldName(value).replace(/^(?:(?:your|my|the|some|new|old)_)+/, '')) || (/^[A-Z]+(?:_[A-Z]+)*$/.test(value) && (/^(?:.*_)?(?:KEY|VALUE)$/.test(value) || isCredentialField(value))) ||
  (/[$<{%]/.test(value) && !(value.match(/\$\{[^{}]*\}/g) ?? []).some(part => /[-=+]/.test(part)) && literalPart(value).replace(/\W/g, '').length < 3) ||
  // Words around a variable, as in `run-${id}`.
  (/\$\{[^{}]*\}/.test(value) && /^[A-Za-z_.:/-]*$/.test(literalPart(value)));
const secretValue = value => realValue(value) && !standIn(value);
// A value that looks like a made-up one wherever it stands: a part with letters and digits mixed, or letters in no order.
const algorithm = /^(?:[a-z]|sha|md|utf|base|rs|es|hs|ps|aes|ed|rsa|oauth|http|ipv|secp|latin|iso)\d+\w{0,3}$/i;
const likelyValue = value => value.length >= 8 && !/\s|:\/\/|^\d{4}-\d\d-\d\d|^[A-Z]+(?:_[A-Z\d]+)+$|^[a-z][\w-]*\.[a-z]{2,}\//.test(value) && secretValue(value) &&
  (randomLetters(value) || value.split(/[-_./:,@]/).some(part => part.length >= 5 && mixed(part) && !algorithm.test(part)));
const oneWord = value => !/\s/.test(value) && secretValue(value) && !commonWord.test(value) && !outcome.test(value);
// The password in an address. One for a real host is hidden with its whole address (passwordUrl). What is left has no user name
// (redis://:VALUE@host), or a local or example host, where only a value that looks made up counts: user:password@localhost stays.
const localHost = /^@(?:(?:tcp|udp|unix)\()?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|(?:db|postgres|mysql|redis|mongo)(?:[-_][\w-]{0,60})?|host\.docker\.internal|(?:[\w-]{1,60}\.){0,4}(?:example(?:\.(?:com|org|net))?|test|invalid|localhost))(?![\w.-])/i;
const samplePassword = /^(?:pass(?:word)?|postgres|mysql|redis|root|admin|user|secret|test|example|changeme)[-_]?\d{0,4}$/i;
const addressPassword = (value, after) => !samplePassword.test(value) && (likelyValue(value) || (secretValue(value) && !localHost.test(after)));
const inCode = (key, value) => names(key) && (secretName(key) ? oneWord(value) : likelyValue(value));

// Only a name with one of these words is read at all, which keeps a text full of other names fast.
const nameWord = String.raw`(?=[\w.$-]{0,120}?(?:pass|pw|secret|token|key|credential|cookie|session|auth|refresh|signature|bearer|otp|jwt|code_verifier))`;
// Where a word begins, also straight after a line break that is written as \n.
const edge = String.raw`(?:(?<![\w.$-]|\\(?=[nrt]))|(?<=\\[nrt]))`;
const nameAt = String.raw`${edge}${nameWord}(?<name>[A-Za-z_$][\w.$-]*)`;
const newLine = String.raw`(?:\r?\n|(?:\\r)?\\n)`, openQuote = '(?=\\\\{0,3}["\'`])';
const program = String.raw`(?:\\\r?\n|[^\n|]){0,300}?\s`;
const assigned = String.raw`${nameAt}[ \t]{0,9}(?::[\w<>. \t|&']{1,49})?(?<![=!<>])[:=](?![=>])(?:\s{40}|\s{0,39}(?!\s))`;
// Code between a name and the value one step further on, and a first text in quotes there.
const glue = '[^\\n:;,{}"\'`]', given = String.raw`\\{0,3}["'][^"'\n]{0,80}["']`;
const quoted = /(\\{0,3}["'`])((?:(?!\1)(?:\\[^\n]|[^\n\\]))*)\1/y, word = /(\\{0,3}["'`]?)((?:(?!\\n)\\[^\s]|[^\s"'`\\])+)/y;
const valueShapes = [
  // tool --password VALUE, --api-key=VALUE, -Ddb.password=VALUE, ["--password", "VALUE"]
  { at: String.raw`${edge}--?${nameWord}(?:D(?=[a-z]))?(?<name>[A-Za-z][\w.-]*)(?<gap>=|[ \t]{1,40}|\\{0,3}["'],\s{0,40}${openQuote})(?!--?[A-Za-z]|[(|<>&;#])`,
    hide: ({ name, gap }, value, open) => isCredentialField(name) && !plainFlag.test(fieldName(name)) && secretValue(value) &&
      (gap === '=' || !commonWord.test(withoutMarks(value))) && (!/^\s{2}/.test(gap) || likelyValue(value)) && (!gap.includes(',') || (open && !/\s/.test(value))) },
  { at: String.raw`${edge}(?:sshpass\s{1,9}-p\s{0,9}|machine[ \t]{1,9}\S{1,200}[ \t]{1,9}login[ \t]{1,9}\S{1,200}[ \t]{1,9}password[ \t]{1,9})`, hide: (_, value) => secretValue(value) },
  { at: String.raw`${edge}(?:mysql|mariadb)(?:-?(?:dump|admin|import|check|show|sh))?\s${program}?-p(?=[^\s])`, hide: (_, value) => secretValue(value) },
  { at: String.raw`${edge}(?:(?:docker|podman|nerdctl|buildah|helm registry)\s{1,9}login\s(?:${program})?-p|mongo(?:sh|dump|restore|export|import)?\s(?:${program})?-p|redis-cli\s(?:${program})?-a)\s{1,9}`,
    hide: (_, value) => oneWord(value) },
  // curl -u user:VALUE
  { at: String.raw`${edge}curl\s(?:${program})?(?:-[A-Za-z]{0,6}[uU]|--(?:proxy-)?user)[ \t=]{0,9}(?=\S)`, afterColon: true, hide: (_, value) => secretValue(value) },
  { at: String.raw`(?:^|\n|\\n)[ \t+>-]{0,40}ENV[ \t]{1,9}${nameWord}(?<name>[A-Za-z_][\w.-]*)[ \t]{1,40}`, word: /()((?:(?!\\n)[^\r\n])+)/y, hide: ({ name }, value) => isCredentialField(name) && secretValue(value) },
  // redis://:VALUE@host, postgres://app:VALUE@localhost, app:VALUE@tcp(host:3306)
  { at: String.raw`(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:@\/"'\`]{0,100}:(?=[^\s@\/"'\`]{1,300}@)`, word: /()([^\s@\/"'`]{1,300})/y, hide: (_, value, open, after) => addressPassword(value, after) },
  { at: String.raw`(?<![\w.:\/-])[\w.-]{1,60}:(?=[^\s@"'\`]{1,200}@(?:tcp|udp|unix)\()`, word: /()([^\s@"'`]{1,200})/y, hide: (_, value, open, after) => addressPassword(value, after) },
  // DefaultEndpointsProtocol=https;AccountName=a;AccountKey=VALUE
  { at: String.raw`\bAccountKey=(?=[a-z0-9+\/]{40})`, word: /()([A-Za-z0-9+/]{40,200}={0,2})/y, hide: (_, value) => secretValue(value) },
  // name := "VALUE", name["key"] = "VALUE", const name string = "VALUE", string Name { get; } = "VALUE"
  { at: String.raw`${nameAt}(?:[ \t]{0,9}:=|\\{0,3}["']\][ \t]{0,9}=|[ \t]{1,9}string[ \t]{0,9}=|[ \t]{0,9}\{[ \t]{0,9}get;[^{}\n]{0,30}\}[ \t]{0,9}=|[ \t]{0,9}[:][ \t]{0,9}(?:&(?:'static )?str|(?:Final\[)?str\]?|String\??|(?:Optional|Secret)[<\[]\w{1,20}[>\]])[ \t]{0,9}=)[ \t]{0,9}${openQuote}`,
    hide: ({ name }, value) => names(name) && secretValue(value) },
  // name => "VALUE", name === "VALUE", config.pass = "VALUE"
  { at: String.raw`${nameAt}(?:\\{0,3}["'])?[ \t]{0,9}(?:=>|[=!]==?|\.equals\()[ \t]{0,9}${openQuote}`, hide: ({ name }, value) => inCode(name, value) },
  { at: String.raw`${nameAt}[ \t]{0,9}[:=][ \t]{0,9}${openQuote}`, hide: ({ name }, value) => name.includes('.') && inCode(name, value) },
  // app.pass=VALUE, //registry.example/:_authToken=VALUE
  { at: String.raw`${edge}${nameWord}(?<name>[A-Za-z][\w-]*\.[\w.-]+|_[A-Za-z]+)=(?=[^\s=>])`, hide: ({ name }, value) => names(name) && likelyValue(value) },
  // set("name", "VALUE")
  { at: String.raw`(?<setter>(?:\.set|setItem|setProperty|setenv|putenv|define)\(\s{0,9})?\\{0,3}["']${nameAt}\\{0,3}["'],\s{0,40}${openQuote}`,
    hide: ({ name, setter }, value) => names(name) && (setter ? inCode(name, value) : likelyValue(value)) },
  // name = given ?? "VALUE", name = test ? "a" : "VALUE", name = os.getenv("X", "VALUE"), name = decode("VALUE"), name = ["VALUE"]
  { at: String.raw`${assigned}${glue}{0,80}?(?:\?\??|\|\||\bor|\?${glue}{1,60}:)\s{0,40}${openQuote}`, hide: ({ name }, value) => inCode(name, value) },
  { at: String.raw`${assigned}${glue}{0,80}?(?:\?\s{0,9}${given}\s{0,9}:|${given}\]?\s{0,9}(?:\+|\?\?|\|\||or\b))\s{0,40}${openQuote}`, hide: ({ name }, value) => inCode(name, value) },
  { at: String.raw`${assigned}[\w.:$ ]{0,60}(?:get|getenv|env|fetch)\(\s{0,9}${given},\s{0,9}${openQuote}`, hide: ({ name }, value) => inCode(name, value) },
  { at: String.raw`${assigned}[\w.:$ ]{0,60}[[(]\s{0,40}${openQuote}`, hide: ({ name }, value) => names(name) && likelyValue(value) },
  // The first search took what stands before the quotes, as in `name = decode("VALUE")` without a declaration.
  { at: String.raw`${nameAt}=\[redacted secret\](?<first>${given},\s{0,9})?${openQuote}`, hide: ({ name, first }, value) => first ? inCode(name, value) : names(name) && likelyValue(value) },
  // The same after a value that the first search took too short, and a label on a line of a text inside JSON.
  { at: String.raw`${nameAt}=\[redacted secret\][ \t]{2,40}`, hide: ({ name }, value) => names(name) && likelyValue(value) },
  { at: String.raw`(?<=\\[nrt])[ \t]{0,40}${nameWord}(?<name>[A-Za-z][\w.-]*)(?<separator>[ \t]{0,9}[:=][ \t]{0,9})(?![|>&<])`, word: /()((?:(?!\\)[^\s"'`,;])+)/y,
    hide: ({ name, separator }, value, open, after) => isCredentialField(name) && secretValue(value) && !commonWord.test(value) && (open || !readsAsCode(name, separator, value, '', after)) },
  // - name: DB_PASSWORD        <add key="password" value="VALUE"/>        WITH PASSWORD 'VALUE'        <password>VALUE</password>
  //   value: VALUE
  { at: String.raw`${edge}(?:name|key)[ \t]{0,9}[:=][ \t]{0,9}\\{0,3}["']?${nameWord}(?<name>[A-Za-z_][\w.-]*)\\{0,3}["']?(?:[ \t]{0,9}${newLine})?[ \t]{0,60}\bvalue[ \t]{0,9}[:=][ \t]{0,9}`, hide: ({ name }, value) => names(name) && secretValue(value) },
  { at: String.raw`\b(?:(?:WITH|ENCRYPTED|USER[ \t]{1,9}\S{1,80}|ROLE[ \t]{1,9}\S{1,80})[ \t]{1,9}PASSWORD|IDENTIFIED[ \t]{1,9}(?:BY|WITH[ \t]{1,9}\S{1,60}[ \t]{1,9}(?:BY|AS)))[ \t]{1,9}(?=\\{0,3}["'])`, hide: (_, value) => secretValue(value) },
  { at: String.raw`<(?:\w{1,40}:)?${nameWord}(?<name>[A-Za-z_][\w.-]*)(?:[ \t][^<>\n]{0,200})?>(?=[^<\n]{1,4000}</)`, word: /()([^<\n]+)/y, hide: ({ name }, value) => names(name) && secretValue(value) && !commonWord.test(value) },
].map(shape => ({ ...shape, at: new RegExp(shape.at, 'gi') }));

function maskValueShape(text, { at, word: plain = word, afterColon, hide }) {
  let out = '', from = 0;
  at.lastIndex = 0;
  for (let m; (m = at.exec(text));) {
    quoted.lastIndex = plain.lastIndex = at.lastIndex;
    const read = quoted.exec(text) ?? plain.exec(text);
    if (!read) continue;
    const closed = read[0].length > read[1].length + read[2].length, colon = afterColon ? read[2].indexOf(':') + 1 : 0;
    const start = read.index + read[1].length + colon, end = read.index + read[1].length + read[2].length;
    if ((!afterColon || colon) && hide(m.groups ?? {}, text.slice(start, end), closed, text.slice(end, end + 40))) {
      out += `${text.slice(from, start)}[redacted secret]`;
      from = at.lastIndex = end;
    } else if (!closed) at.lastIndex = Math.max(at.lastIndex, end);
  }
  return out + text.slice(from);
}
// password: |
//   VALUE
const blockStart = new RegExp(String.raw`${nameAt}\\{0,3}["']?:[ \t]{1,9}[|>][-+\d]{0,2}[ \t]{0,9}(?:#[^\n\\]{0,200})?(?=${newLine}[ \t])`, 'gi');
const blockLine = new RegExp(String.raw`(${newLine})([ \t]*)((?:(?!${newLine})[^\n])*)`, 'y');
function maskBlocks(text) {
  let out = '', from = 0;
  blockStart.lastIndex = 0;
  for (let m; (m = blockStart.exec(text));) {
    let at = blockStart.lastIndex, indent;
    const named = names(m.groups.name);
    for (let line; (blockLine.lastIndex = at, line = blockLine.exec(text)); at = blockLine.lastIndex) {
      const [, , space, value] = line;
      if (value && !space.startsWith(indent ??= space)) break;
      if (!named || !secretValue(value)) continue;
      const end = blockLine.lastIndex;
      out += `${text.slice(from, end - value.length)}[redacted secret]`;
      from = end;
    }
    blockStart.lastIndex = at;
  }
  return out + text.slice(from);
}
// "back-end key: VALUE". The word is no edge of a private key, so the line stays, but not a value in it or in the next line.
// A commit ID or the path of a source file stays readable.
const afterPhrase = /(?<=[A-Za-z])-end(?=\s)[^\n]*(?:\n[^\n]*)?/gi;
const maskAfterPhrase = part => !/key|private/i.test(part) ? part : part.replace(/[^\s"'`,;()<>[\]{}=]{12,}/g, value =>
  !/^(?!\d+$)(?:[0-9a-f]{7,12}|[0-9a-f]{40})$|^(?:[\w@.~-]+\/)+[\w.-]+\.(?:[cm]?[jt]sx?|json|md|py|go|rs|css|html|sh)[.:]?$/i.test(value) && (likelyValue(value) || /\d{16}|[a-z]{24}|[A-Za-z]{32}/.test(value)) ? '[redacted secret]' : value);
const maskOtherShapes = text => maskBlocks(valueShapes.reduce(maskValueShape, text.replace(afterPhrase, maskAfterPhrase)))
  // "X-Auth-Token: [Bearer VALUE]": the first search took "[Bearer" for the value.
  .replace(/(=\[redacted secret\][ \t]{1,9})([^\s[\]]{6,})(?=\])/g, (match, before, value) => /^[a-z]{1,15}$/.test(value) ? match : `${before}[redacted secret]`);
// `code: false` also hides what reads as source code after a credential name.
export function maskCredentialFields(text, { code = true } = {}) {
  const headers = String(text).replace(headerText, (match, key, separator, value) => {
    const cookie = /cookie$/i.test(key);
    return (cookie ? realCookie(value) : realValue(value, 1) && !(code && templatedHeader.test(value))) ? `${key}=[redacted secret]${lineBreaks(separator)}` : match;
  });
  // Header names were judged by the header rule, which reads the whole header value.
  const labels = headers.replace(labelText, (match, prefix, key, separator, value, at, whole) => isValue(key, value) &&
    !(code && readsAsCode(key, separator, value, whole.slice(Math.max(0, at - 12), at) + prefix, whole.slice(at + match.length, at + match.length + 40))) ? `${prefix}${key}=[redacted secret]${lineBreaks(separator)}` : match);
  const known = labels.replace(bearerText, '$1[redacted secret]').replace(basicText, (match, basic, value, at, whole) => isBasicLogin(value, whole.slice(Math.max(0, at - 80), at)) ? `${basic}[redacted secret]` : match);
  // Last, so that it can only add to what the rules before it hide.
  return code ? maskOtherShapes(maskMissedLabels(known)) : known;
}
// Medium-precision hits (labels, headers, Bearer) are masked at every sink; intake only warns about them.
export function hasCredentialFieldText(text) {
  return maskCredentialFields(text) !== String(text);
}
export function hasCredentialHints(value, depth = 0) {
  if (typeof value === 'string') return hasCredentialFieldText(value);
  if (!value || typeof value !== 'object' || depth > MAX_DEPTH) return false;
  return Object.entries(value).some(([key, item]) => (typeof item === 'string' && isCredentialField(key) && explicitValue(item)) || hasCredentialHints(item, depth + 1));
}

// Scan verified artifact bytes before any output slice. Only recognized gzip
// and ZIP containers are decoded; other formats keep the existing text scan.
const artifactArchiveLimit=64*1024*1024;
const artifactMemberLimit=256;
const archiveRefusal=reason=>({unscannable:reason});

function archiveError(reason){throw Object.assign(new Error(reason),{archiveReason:reason});}
function ensureArchive(ok,reason='invalid_archive'){if(!ok)archiveError(reason);}
function archiveBudget(budget,packed){
  return Math.min(budget.remaining,Math.max(1,packed)*100);
}
function debitArchive(budget,amount){
  ensureArchive(amount<=budget.remaining,'output_limit');
  budget.remaining-=amount;
}
function checkedInflate(input,budget,decode){
  const limit=archiveBudget(budget,input.length);
  try {
    const {buffer,engine}=decode(input,{maxOutputLength:Math.max(1,limit),info:true});
    ensureArchive(engine.bytesWritten===input.length);
    ensureArchive(buffer.length<=limit,'output_limit');
    debitArchive(budget,buffer.length);
    return buffer;
  } catch(error) {
    if(error.archiveReason) throw error;
    archiveError(error.code==='ERR_BUFFER_TOO_LARGE'?'output_limit':'invalid_archive');
  }
}

function zipDirectoryEnd(bytes){
  const u16=o=>bytes.readUInt16LE(o),u32=o=>bytes.readUInt32LE(o);
  let end=-1;
  for(let p=bytes.length-22;p>=Math.max(0,bytes.length-22-0xffff);p--){
    if(u32(p)===0x06054b50&&p+22+u16(p+20)===bytes.length){
      ensureArchive(end===-1);
      end=p;
    }
  }
  return end;
}

function* zipArtifactMembers(bytes,budget,end){
  ensureArchive(end>=0);
  const u16=o=>bytes.readUInt16LE(o),u32=o=>bytes.readUInt32LE(o);
  const count=u16(end+10),start=end-u32(end+12),base=start-u32(end+16);
  ensureArchive(u16(end+4)===0&&u16(end+6)===0&&u16(end+8)===count,'unsupported_zip');
  ensureArchive(count<=budget.members,'member_limit');
  budget.members-=count;
  ensureArchive(base>=0&&start>=base);
  let p=start;
  const entries=[];
  for(let i=0;i<count;i++){
    ensureArchive(p+46<=end&&u32(p)===0x02014b50);
    const flags=u16(p+8),method=u16(p+10),crc=u32(p+16),packed=u32(p+20),size=u32(p+24);
    const nameLength=u16(p+28),offset=base+u32(p+42);
    const next=p+46+nameLength+u16(p+30)+u16(p+32);
    ensureArchive(nameLength>0&&next<=end&&offset+30<=start);
    ensureArchive(u16(p+34)===0&&(flags&~0x080e)===0&&(method===0||method===8),'unsupported_zip');
    ensureArchive(u32(offset)===0x04034b50&&u16(offset+6)===flags&&u16(offset+8)===method);
    ensureArchive(u16(offset+26)===nameLength);
    const data=offset+30+nameLength+u16(offset+28);
    ensureArchive(data+packed<=start);
    ensureArchive(bytes.subarray(offset+30,offset+30+nameLength).equals(bytes.subarray(p+46,p+46+nameLength)));
    if(!(flags&8))ensureArchive(u32(offset+14)===crc&&u32(offset+18)===packed&&u32(offset+22)===size);
    entries.push({flags,method,crc,packed,size,offset,data});
    p=next;
  }
  ensureArchive(p===end);
  entries.sort((a,b)=>a.offset-b.offset);
  // A leading prefix is allowed, but no gaps or overlaps among local members.
  let previousEnd=entries[0]?.offset??start;
  for(let i=0;i<entries.length;i++){
    const {flags,method,crc,packed,size,offset,data}=entries[i];
    const next=entries[i+1]?.offset??start;
    const payloadEnd=data+packed;
    ensureArchive(offset===previousEnd&&payloadEnd<=next);
    if(flags&8){
      const hasSignature=next-payloadEnd===16&&u32(payloadEnd)===0x08074b50;
      const desc=payloadEnd+(hasSignature?4:0);
      ensureArchive(next-desc===12&&u32(desc)===crc&&u32(desc+4)===packed&&u32(desc+8)===size);
    } else ensureArchive(payloadEnd===next);
    previousEnd=next;
    ensureArchive(size<=archiveBudget(budget,packed),'output_limit');
    const payload=bytes.subarray(data,payloadEnd);
    let output;
    if(method===0){
      ensureArchive(packed===size);
      debitArchive(budget,size);
      output=payload;
    } else {
      // Also cap actual deflate output at the declared member size.
      const memberBudget={remaining:Math.min(budget.remaining,size)};
      output=checkedInflate(payload,memberBudget,inflateRawSync);
      debitArchive(budget,output.length);
      ensureArchive(output.length===size);
    }
    ensureArchive(crc32(output)===crc);
    yield output;
  }
  ensureArchive(previousEnd===start);
}

function scanArtifactBytes(bytes,budget,depth){
  const signature=bytes.length>=4?bytes.readUInt32LE(0):0;
  const gzip=bytes[0]===0x1f&&bytes[1]===0x8b;
  const leadingZip=[0x04034b50,0x06054b50,0x08074b50,0x02014b50].includes(signature);
  const rawRule=artifactTextRule(bytes);
  if(rawRule)return rawRule;
  const end=gzip?-1:zipDirectoryEnd(bytes);
  if(!gzip&&!leadingZip&&end<0)return null;
  ensureArchive(depth<=1,'nesting_limit');
  if(gzip)return scanArtifactBytes(checkedInflate(bytes,budget,gunzipSync),budget,depth+1);
  for(const member of zipArtifactMembers(bytes,budget,end)){
    const rule=scanArtifactBytes(member,budget,depth+1);
    if(rule)return rule;
  }
  return null;
}

export function artifactSecretRule(bytes) {
  try{return scanArtifactBytes(Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes),{remaining:artifactArchiveLimit,members:artifactMemberLimit},0);}
  catch(error){return archiveRefusal(error.archiveReason??'invalid_archive');}
}

// Where in a patch the scan above finds something, for the person who has to change it: " in FILE, line N", and never the
// text. Empty when the bytes are no patch, or when what was found lies in no single line or is the file name itself.
export function artifactSecretPlace(bytes,spot=artifactSecretSpot(bytes)) {
  return spot?` in ${spot.file}, line ${spot.line}${spot.change==='removed'?' (removed)':''}`:'';
}
// A file name of a patch that may be repeated: short, on one line, and with nothing in it that looks like a secret.
const safePatchName=name=>typeof name==='string'&&name.length<=300&&!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(name)&&artifactTextRule(Buffer.from(name))===null&&maskCredentialFields(name,{code:false})===name?name:null;
// The same place as fields: {file, line, change}, or null.
export function artifactSecretSpot(bytes) {
  const lines=Buffer.from(bytes).toString('utf8').split('\n');
  const found=(from,to)=>artifactTextRule(Buffer.from(lines.slice(from,to).join('\n')))!==null;
  let from=0,to=lines.length;
  if(!found(from,to)) return null;
  while(to-from>1) {
    const middle=(from+to)>>1;
    if(found(from,middle)) to=middle; else if(found(middle,to)) from=middle; else return null;
  }
  let file=null,oldLine=0,newLine=0,oldLeft=0,newLeft=0;
  for(let i=0;i<=from;i++) {
    const line=lines[i],mark=line[0];
    if(oldLeft>0||newLeft>0) {
      if(i===from) return file?{file,line:mark==='-'?oldLine:newLine,change:mark==='-'?'removed':mark==='+'?'added':'context'}:null;
      if(mark!=='+'&&mark!=='\\') { oldLine++;oldLeft--; }
      if(mark!=='-'&&mark!=='\\') { newLine++;newLeft--; }
      continue;
    }
    const hunk=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if(hunk) { oldLine=+hunk[1];oldLeft=+(hunk[2]??1);newLine=+hunk[3];newLeft=+(hunk[4]??1); }
    else if(line.startsWith('diff --git ')) file=null;
    else if(/^(?:---|\+\+\+) /.test(line)) {
      const name=line.slice(4).replace(/\t?\r?$/,'').replace(/^("?)[ab]\//,'$1');
      if(name!=='/dev/null') file=safePatchName(name);
    }
  }
  return null;
}

const opaqueChallengeValue=value=>/[A-Za-z0-9_.~+\/=:\-]{16,}/.test(value);
const standardMetadataSegments=new Set(['.well-known','oauth-protected-resource','oauth-authorization-server','openid-configuration']);
export function publicChallengeParameterValue(name,value) {
  if(typeof value!=='string'||/[\r\n]/.test(value)) return false;
  if(/^resource_metadata=$/i.test(name)) {
    if(/\s/.test(value)) return false;
    try {
      const url=new URL(value);
      if(!['http:','https:'].includes(url.protocol)||!url.hostname||url.username||url.password) return false;
      const pathname=decodeURIComponent(url.pathname);
      return !pathname.split('/').some(part=>!standardMetadataSegments.has(part)&&opaqueChallengeValue(part))&&
        !opaqueChallengeValue(decodeURIComponent(url.search))&&!opaqueChallengeValue(decodeURIComponent(url.hash));
    } catch { return false; }
  }
  return /^error_description=$/i.test(name)&&!opaqueChallengeValue(value);
}

// What stands after "Bearer" is a login challenge with public values only: `error=invalid_token`, or a quoted parameter that
// publicChallengeParameterValue accepts. Every parameter after it has one of the names of a challenge and holds no opaque value.
// An address may begin with a variable, as in `resource_metadata="${origin}/.well-known/..."`.
function challengeParameter(found,after) {
  const values=[];let rest=after;
  if(!/^error=(?:invalid_request|invalid_token|insufficient_scope)\.?$/i.test(found)) {
    const first=/^"([^"\r\n]*)"/.exec(rest);
    if(!first) return false;
    values.push([found,first[1]]);rest=rest.slice(first[0].length);
  }
  for(let next;(next=/^\s*,\s*([A-Za-z_]{1,40}=)(?:"([^"\r\n]*)"|([^\s"',]*))/.exec(rest));rest=rest.slice(next[0].length)) values.push([next[1],next[2]??next[3]]);
  if(/^\s*,\s*[^\s"',=]{1,60}\s*=/.test(rest)) return false;
  return values.every(([name,value],i)=>{
    if(!/^(?:error|error_description|error_uri|scope|realm|resource_metadata)=$/i.test(name)) return false;
    if(i>0&&!/^resource_metadata=$/i.test(name)) return !opaqueChallengeValue(value);
    const address=value.replace(/^\$\{[A-Za-z_$][\w$.]{0,60}\}(?=\/)/,'https://unit.invalid');
    // The parts of an address are also read together, so that "/" does not hide a key.
    return publicChallengeParameterValue(name,address)&&(!/^resource_metadata=$/i.test(name)||
      !opaqueChallengeValue(decodeURIComponent(new URL(address).pathname).split('/').filter(part=>!standardMetadataSegments.has(part)).join('')));
  });
}

function artifactTextRule(bytes,scanEncoded=true) {
  const text=bytes.toString('utf8');
  if(knownPattern&&text.search(knownPattern)!==-1) return 'registered_credential';
  if(privateKeyHeader.test(text)||pemBodyRanges(text).next().done===false) return 'private_key_armor';
  for(const match of text.matchAll(bearerText)) {
    // A parameter of a login challenge (RFC 6750: `Bearer error="..."`) is not itself a bearer value. Every other scanner
    // still sees the original text, including the parameter's value.
    if(scanEncoded&&challengeParameter(match[2],text.slice(match.index+match[0].length,match.index+match[0].length+2000))) continue;
    return 'bearer_credential';
  }
  for(const match of text.matchAll(basicText)) if(basicLogin(match)) return 'basic_credential';
  if(hasRealToken(text)) return 'token_format';
  if(refusablePasswordUrl.test(text)) return 'password_url';
  if(scanEncoded) for(const match of text.matchAll(/(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9+/_-])/g)) {
    const encoded=match[0];
    if(encoded.length>1024*1024) continue;
    const normalized=encoded.replaceAll('-','+').replaceAll('_','/');
    const decoded=Buffer.from(normalized,'base64');
    if(decoded.toString('base64').replace(/=+$/,'')!==normalized.replace(/=+$/,'')) continue;
    const decodedText=decoded.toString('utf8');
    if(!Buffer.from(decodedText,'utf8').equals(decoded)) continue;
    const rule=artifactTextRule(decoded,false);
    if(rule) return rule;
  }
  return null;
}

// The text core every sink shares: known values, strong formats, then labelled values. JSON text first gets the
// structural split check, so a credential split across its fields or elements is masked like a structured one.
const maskCore = text => maskCredentialFields(redactSecrets(text).text);
export const maskText = text => maskCore(splitSafeJson(text) ?? String(text));

// A credential may be split across sibling strings ("Bearer" / value, "password=" / value). If scanning the
// siblings joined masks more than scanning each alone, none of them can be trusted.
// Keep armor context when a header and its body occupy separate fields. The
// ordinary sibling pass intentionally joins already-masked text, which otherwise
// erases the header before a short/truncated body can be recognized.
const keyRow = /^(?:[A-Za-z0-9+/]{4,}={0,2}|(?:Proc-Type|DEK-Info|Version|Comment):.*)?$/;
// A block that ends in its rows, without an END line: its BEGIN line and the end of its rows, which is enough to know the next
// field by. The whole block would be read again for every field after it.
function cutKeyBlock(text) {
  const lines = text.split(/\r?\n/), begin = lines.findLastIndex(line => /^\s*-+BEGIN\b.*-\s*$/.test(line));
  const rows = lines.slice(begin + 1).map(row => row.trim());
  return begin >= 0 && rows.some(Boolean) && rows.every(row => keyRow.test(row)) ? `${shortBegin(lines[begin])}\n${rows.join('\n').slice(-200)}` : null;
}
// The BEGIN line is read again for every field after it, so an endless one stands for an ordinary one.
const shortBegin = line => line.length > 1000 ? `-----BEGIN ${'PRIVATE KEY'}-----` : line;
function maskArmorContinuations(raws, cleaned, cut = false) {
  let header = null;
  for (let i = 0; i < raws.length; i++) {
    const raw = raws[i];
    if (typeof raw !== 'string') { header = null; continue; }
    // Only an isolated, recognized BEGIN banner starts cross-field context.
    // Complete secrets in one field must not absorb unrelated neighbours.
    // With `cut`, a block that ends in its rows goes on in the next field as well.
    const open = /^\s*-+BEGIN[^\r\n]+-\s*$/.test(raw) ? shortBegin(raw) : cut ? cutKeyBlock(raw) : null;
    if (open !== null && [...armorMaskRanges(raw, false)].length) {
      header = open;
      continue;
    }
    if (header === null) continue;
    // A commit identifier beside a cut block is no row of it.
    if (cut && /^\s*(?:[0-9a-f]{40}|[0-9a-f]{64})\s*$/i.test(raw)) { header = null; continue; }
    const lines = raw.trim().split(/\r?\n/);
    const footer = line => /^-+END[^\r\n]+-$/.test(line);
    const payload = lines.filter(line => !footer(line));
    // Require actual multiline/base64 material, never arbitrary prose. A short
    // final line is accepted together with a footer or an earlier body line.
    const material = payload.length > 0 && payload.every(line => /^[A-Za-z0-9+/]{4,}={0,2}$/.test(line)) &&
      (payload.some(line => line.length >= 16) || lines.some(footer));
    if (!material) { header = null; continue; }
    const joined = header + '\n' + raw;
    const start = header.length + 1;
    if ([...armorMaskRanges(joined, false)].some(range => range.start < joined.length && range.end > start)) {
      cleaned[i][1] = '[redacted secret]';
      cleaned[i][2] = true;
    }
    if (lines.some(footer)) header = null;
  }
}
// A list of arguments: ["tool", "--password", "VALUE"].
function maskFlagArguments(raws, cleaned) {
  for (let i = 1; i < raws.length; i++) if (typeof raws[i - 1] === 'string' && typeof raws[i] === 'string' && /^--?[A-Za-z][\w.-]*$/.test(raws[i - 1]) &&
    maskValueShape(JSON.stringify([raws[i - 1], raws[i]]), valueShapes[0]).includes('[redacted secret]')) cleaned[i][1] = '[redacted secret]';
}
function splitSiblings(raws, cleaned) {
  joinSiblings(raws, cleaned);
  // After the search above, so that they can only add to what it hides.
  maskArmorContinuations(raws, cleaned, true);
  maskFlagArguments(raws, cleaned);
  return cleaned;
}
function joinSiblings(raws, cleaned) {
  maskArmorContinuations(raws, cleaned);
  const at = raws.flatMap((item, i) => typeof item === 'string' && !cleaned[i][2] && !isHandle(cleaned[i][0], item) ? [i] : []);
  if (at.length < 2) return cleaned;
  const texts = at.map(i => raws[i]);
  const kept = text => text.replaceAll('[redacted secret]', '').length;
  // Join the pieces after each is masked on its own: a secret that is complete in one piece is already a mask and
  // cannot absorb its neighbour, so only a secret that needs two pieces is found.
  // Code after a credential name counts as hidden here, so that it is no name for the piece after it.
  const strict = text => maskCredentialFields(redactSecrets(text).text, { code: false });
  const masked = texts.map(strict), remasked = masked.map(strict);
  const hides = (parts, clean, glue) => kept(strict(parts.join(glue))) < kept(clean.join(glue));
  // Nothing to find in the pieces together: the usual case, and the end for a record such as { route: "token", method: "POST" }.
  if (!['', ' ', '='].some(glue => hides(masked, remasked, glue))) return cleaned;
  // A name in one piece and its value in the next (empty pieces aside). A sentence that ends in a word such as "pass" or
  // "session" is no name for the sentence after it; a value is one word, starts with letters and digits mixed, or is up to
  // eight words without punctuation (a passphrase). An identifier such as a request_id neither names a value nor is one.
  const words = text => text.trim().split(/\s+/);
  // These labels name whatever comes next: one that says password, passphrase or secret, one with an article ("the staging
  // session"), and one that begins in lower-case and ends in token, key or credential ("staging token"). The goal of a
  // job, such as "Rotate the token", is none of them.
  const plainLabel = label => words(label).length <= 8 && (/(?:pass(?:word|phrase|wd)|secret)\W*$/i.test(label) ||
    /^\W*(?:the|your|our|my|an?)\s/i.test(label) || /^\W*[a-z].*(?:token|key|credentials?)\W*$/s.test(label));
  // After any other short label, text that begins in lower-case may be the value; a sentence begins with a capital.
  const mayBeValue = (label, next) => words(label).length <= 6 && /^\W*[a-z]/.test(next);
  const sentence = text => words(text).length > 1 && !mixedRun(words(text)[0]) && (/[.,:;?!]/.test(text) || words(text).length > 8);
  const prose = (label, next) => words(label).length > 1 && !plainLabel(label) && !mayBeValue(label, next) && sentence(next);
  const filled = masked.flatMap((text, i) => text.trim() ? [i] : []), name = i => String(cleaned[at[i]][0]);
  const correlation = new Set(filled.filter(i => correlationFields.has(fieldName(cleaned[at[i]][0]))));
  const real = filled.filter(i => realValue(masked[i]));
  // The last field that says it holds a value. In a list without field names, one word of letters and digits may be the value.
  // One is enough: whether a piece is a name does not depend on which value follows. So a long list costs no more than its length.
  const valueField = real.findLast(i => /^(?:value|val|default|example)$/i.test(name(i)) ||
    (/^\d+$/.test(name(i)) && words(masked[i]).length === 1 && mixedRun(masked[i])));
  // The goal of a job may end in "every check pass". The text after it is a task when it has more than one word and none that
  // mixes letters and digits.
  const goalOfAJob = (i, next) => name(i) === 'objective' && ordinaryPass.test(words(masked[i]).slice(-2).join('_').toLowerCase().replace(/\W+$/, '')) &&
    words(masked[next]).length > 1 && !mixedRun(masked[next]) && !randomLetters(masked[next]);
  const pair = (i, j) => hides([masked[i], masked[j]], [remasked[i], remasked[j]], '=');
  const values = real.filter(i => !correlation.has(i));
  let nextValue = 0;
  const named = filled.slice(0, -1).some(i => {
    if (correlation.has(i) || isCancelReason(fieldName(name(i)), cleaned)) return false;
    // "true" or a very short piece between the two is no value. A field that is called "value" is one, also after a note.
    while (values[nextValue] <= i) nextValue++;
    const next = values[nextValue];
    return (next !== undefined && !prose(masked[i], masked[next]) && !goalOfAJob(i, next) && pair(i, next)) || (valueField > i && pair(i, valueField));
  });
  if (!named && !['', ' '].some(glue => hides(masked, remasked, glue))) return cleaned;
  for (const i of at) cleaned[i][1] = '[redacted secret]';
  return cleaned;
}

// Known values, armor and PEM bodies (armorMaskRanges), a dashless armor header, and base64 lines that continue a
// masked block. No long-run, entropy or decode-and-withhold rules: mature redactors document those as the main source
// of false positives.
function logTextRanges(text, armor = true) {
  const ranges = armor ? [...armorMaskRanges(text, true), ...pemBodyRanges(text)] : [];
  const dashless = /(?:^|\n)BEGIN[ \t]+PRIVATE[ \t]+KEY[ \t]*\r?\n[A-Za-z0-9+/]{16,}={0,2}/i.exec(text);
  if (dashless) ranges.push({ start: dashless.index, end: text.length });
  if (armor) {
    const lines = [...text.matchAll(/[^\r\n\u2028\u2029]+/g)];
    const masked = lines.map(line => ranges.some(range => range.start < line.index + line[0].length && range.end > line.index));
    const footer = line => /END[^\r\n]*KEY/i.test(line?.[0] ?? '');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^[ \t]*[A-Za-z0-9+/]{4,}={0,2}[ \t]*$/.test(line[0]) &&
          (masked[i - 1] || masked[i + 1] || footer(lines[i + 1]))) {
        ranges.push({ start: line.index, end: line.index + line[0].length });
      }
    }
  }
  return ranges;
}

function redactLogText(value, keywords = true, armor = true) {
  // Mask the whole input, then clip: a token or quoted value crossing the cutoff cannot leak a prefix.
  const ranges = logTextRanges(value, armor).sort((a, b) => a.start - b.start);
  const chunks = [];
  let cursor = 0;
  for (const { start, end } of ranges) {
    if (end <= cursor) continue;
    chunks.push(value.slice(cursor, Math.max(cursor, start)), '[redacted secret]');
    cursor = end;
  }
  chunks.push(value.slice(cursor));
  const text = keywords ? maskCredentialFields(chunks.join('')) : chunks.join('');
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + '…[truncated]' : text;
}

// Redact credential-bearing field values even when their contents are opaque.
export function redactLogEntry(value, seen = new WeakSet(), depth = 0, idValue = false) {
  if (depth > 100) return '[depth]';
  if (typeof value === 'string') return redactLogText(splitSafeJson(value) ?? value);
  if (typeof value === 'function') return undefined;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `[binary ${value.byteLength} bytes]`;
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
  }
  if (Array.isArray(value)) {
    const output = Array.from(value, item => redactLogEntry(item, seen, depth + 1, idValue));
    if (Array.from(value).every(item => typeof item === 'string')) {
      // Empty joins catch material or markers split in the middle of a word;
      // newline joins preserve the shape of arrays containing separate lines.
      for (const separator of ['', '\n']) {
        if (value.reduce((total, item) => total + item.length + separator.length, 0) > MAX_TEXT) {
          seen.delete(value);
          return value.map(() => '[redacted secret]');
        }
        const joined = value.join(separator);
        const ranges = logTextRanges(joined);
        let start = 0;
        for (let i = 0; i < value.length; i++) {
          const end = start + value[i].length;
          if (ranges.some(range => range.start < end && range.end > start)) output[i] = '[redacted secret]';
          start = end + separator.length;
        }
      }
    }
    seen.delete(value);
    // A credential split across elements (['Bearer', value], ['password=', value]). Elements the join pass already
    // masked take no further part, so unrelated neighbours stay readable.
    if (idValue) return output;
    return splitSiblings(Array.from(value), output.map((clean, i) => [i, clean, clean === '[redacted secret]'])).map(([, clean]) => clean);
  }
  if (value && typeof value === 'object') {
    const raws = [], entries = [], names = new Set(), nextSuffix = new Map();
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'function') continue;
      const base = redactLogText(key);
      let name = base, suffix = nextSuffix.get(base) ?? 2;
      while (names.has(name)) name = `${base} (${suffix++})`;
      nextSuffix.set(base, suffix);
      names.add(name);
      const normalized = key.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
      let clean;
      if (isHandleOf(key, item, value.request_id)) clean = item;
      else if (correlationFields.has(normalized) || normalized === 'request_ids') clean = redactLogEntry(item, seen, depth + 1, true);
      else if (normalized === 'code') clean = typeof item === 'number' || (typeof item === 'string' && /^[A-Z0-9_]{1,40}$/.test(item)) ? (typeof item === 'string' ? redactLogText(item, false) : item) : '[redacted secret]';
      else if (safeStructuredFields.has(normalized)) clean = redactLogEntry(item, seen, depth + 1);
      else if (isCredentialField(key)) clean = '[redacted secret]';
      else clean = redactLogEntry(item, seen, depth + 1);
      raws.push(item);
      // Safe names skip only the name rule: their values still take part in the split check.
      entries.push([name, clean, clean === '[redacted secret]']);
    }
    seen.delete(value);
    return Object.fromEntries(splitSiblings(raws, entries).map(([name, clean]) => [name, clean]));
  }
  return value;
}

// JSON text bound for a sink: run structural explicit-field checks first, so ordinary JSON values (identifier keys,
// long base64 fields) pass unchanged; the text core then masks the serialized text.
function splitJson(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > MAX_DEPTH) return value;
  const keys = Object.keys(value), raws = keys.map(key => value[key]);
  const entries = keys.map((key, i) => {
    const item = raws[i];
    const explicitScalar = typeof item === 'number' && !/(?:^|_)tokens$/.test(fieldName(key))
      || typeof item === 'string' && explicitValue(item) && !realValue(item);
    const mask = isCredentialField(key) && ((item !== null && typeof item === 'object') || explicitScalar);
    return [key, mask ? '[redacted secret]' : splitJson(item, depth + 1), false];
  });
  const out = Array.isArray(value) ? [] : {};
  for (const [key, clean] of splitSiblings(raws, entries)) out[key] = clean;
  return out;
}
// Strings that belong to one record: any that combine into a secret are masked; the others are returned unchanged.
export const splitFields = texts => splitSiblings(texts, texts.map((text, i) => [i, text, false])).map(([, clean]) => clean);
function splitSafeJson(value) {
  const text = String(value);
  if (!/^\s*[[{"]/.test(text)) return undefined;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!parsed || (typeof parsed !== 'object' && typeof parsed !== 'string')) return undefined;
  const cleaned = JSON.stringify(splitJson(parsed));
  // The text scans below read escape sequences literally. Serialized again, the parsed value spells every key and
  // string in its decoded form, so a secret written with a \u escape is found. Clean JSON keeps its own formatting.
  const screened = maskCore(cleaned);
  if (cleaned === JSON.stringify(parsed) && screened === cleaned) return undefined;
  // The same values in the text as it was laid out, unless the layout would show a word that the one-line text hides.
  const laidOut = replaceInJson(text, parsed, JSON.parse(cleaned));
  return laidOut !== null && hidesAsMuch(maskCore(laidOut), screened, cleaned) ? laidOut : cleaned;
}
const hidesAsMuch = (shown, strict, source) => {
  const words = text => new Set(text.match(/[^\s"\\,:[\]{}]{3,}/g));
  const allowed = words(strict), seen = words(shown);
  for (const word of words(source)) if (!allowed.has(word) && seen.has(word)) return false;
  // A value of pieces shorter than three, such as "9f:86:d0", has no word to compare, so the one-line text decides.
  for (const [text] of source.matchAll(/"(?:[^"\\]|\\.)*"/g)) if (text.length > 7 && !/[^\s"\\,:[\]{}]{3}/.test(text)) return false;
  return true;
};

// Free text bound for an outside sink (alerts, owner reports, MCP error text).
export function redactSinkText(value) {
  const json = splitSafeJson(value);
  if (json !== undefined) value = json;
  // The armor scanner runs once, first, over the whole input, so its exact spans survive and nothing is clipped before
  // it is masked. The log pass then adds the encoding and label checks and clips.
  return redactLogText(redactSecrets(String(value)).text, true, false);
}

function redactEntry(value,key,item,depth,seen) {
  // A credential-bearing container is private as a whole; numeric token usage is not.
  if(isCredentialField(key)&&(
    (item!==null&&typeof item==='object')||
    ((typeof item==='string'||(typeof item==='number'&&!/(?:^|_)tokens$/.test(fieldName(key))))&&explicitValue(item))
  )) return '[redacted secret]';
  // Old previews can start inside a PEM body and have no recognizable markers.
  // Only bridge-generated, versioned evidence can attest a complete scan.
  if(key==='diff_preview'&&typeof item==='string'&&value.output_redaction_version!==1) return '[legacy diff preview withheld; owner patch required]';
  if(key==='output_preview'&&typeof item==='string'&&value.output_redaction_version!==1&&value.evidence?.output_redaction_version!==1) return '[legacy check output withheld; owner artifact required]';
  return redactOutput(item,depth+1,seen);
}

const absolutePath = /(?<![\w./~:@-])((?:\/[\w.@+=-]+){2,})/g;
// A log names files by where the runner kept them. The worker needs the repository path, not the runner's directory layout: a path
// inside the checkout becomes repository-relative, and any other absolute path keeps only its file name.
export function stripAbsolutePaths(text) {
  return String(text)
    .replace(/\/(?:home\/runner\/work|__w|github\/workspace)\/[^/\s]+(?:\/[^/\s]+)?\//g, '')
    .replace(/\b[A-Za-z]:\\a\\[^\\\s]+\\[^\\\s]+\\/g, '')
    .replace(/\b[A-Za-z]:\\(?:[^\\\s:*?"<>|]+\\)*([^\\\s:*?"<>|]+)/g, '$1')
    .replace(absolutePath, match => match.split('/').pop());
}

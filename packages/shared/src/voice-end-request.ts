/** A command in the person's own finished speech, never an instruction
 * extracted from a quotation, transcript fragment or tool argument. */
export function requestsCallEnd(text: string): boolean {
  const sentence = text.trim().toLowerCase().replaceAll("’", "'").replace(/[,\s]+/gu, " ").replace(/[.!]+$/u, "");
  // Allow a work request followed by a distinct command, but never search
  // arbitrary prose for a suffix (e.g. “tell the agent to ... then hang up”).
  const direct = sentence.replace(/^(?:yes|okay|ok|please) /u, "");
  const command = (/^(?:can|could|will) you /u.test(direct) ? direct.replace(/\?$/u, "") : direct)
    .replace(/^(?:summarize (?:this|that|the work)|wrap (?:this|it) up|run (?:the )?(?:tests|build)) (?:and then |and |then )/u, "")
    .replace(/^(?:after this|when you're done|when you are done|after that) /u, "")
    .replace(/^(?:please |let's |let us |can you |could you |will you )/u, "");
  return /^(?:end (?:the|this|our) call|hang up)(?: now| after this| after that| when you're done| when you are done)?(?: please)?$/u.test(command);
}

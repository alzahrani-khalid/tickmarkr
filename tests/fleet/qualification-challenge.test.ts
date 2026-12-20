import { expect, test } from "vitest";
import { challengePrompt, score } from "../../src/fleet/qualification-challenge.js";

test.each(["00", "01", "10", "11"])("both hidden batteries discriminate boundary and prefix-sum faults for variant %s", variant => {
  const nonce = variant.padEnd(32, "0"), prompt = challengePrompt(nonce);
  const cmp = prompt.includes("strictly greater") ? "<=" : "<", long = prompt.includes("longest");
  const answer = [nonce, [cmp, 1, 0], ["-", -1, long ? "first" : "last", long ? "max" : "min"]];
  const text = JSON.stringify(answer);
  expect(score(JSON.stringify(answer, null, 2), nonce)).toEqual(answer);
  for (const wrong of [text.replace(`"${cmp}"`, `"${cmp === "<" ? "<=" : "<"}"`), text.replace(",1,0", ",0,0"),
    text.replace(",1,0", ",1,-1"), text.replace('"-"', '"+"'), text.replace(",-1,", ",0,"), text.replace(",1,0", ",1,1e-999"),
    text.replace(long ? "max" : "min", long ? "min" : "max"), text.replace(long ? "first" : "last", long ? "last" : "first"),
    text.replace('"-"', '"alert(1)"'), text + text, `[${text}]`, `answer: ${text}`, text.slice(1)]) {
    expect(score(wrong, nonce)).toBeUndefined();
  }
});

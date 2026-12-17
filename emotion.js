export const emotions = {
  happy: ["happy", "happiness", "joy", "smile", "smiling", "laugh", "excited", "cheer"],
  sad: ["sad", "sadness", "cry", "crying", "tears", "sorrow"],
  angry: ["angry", "anger", "mad", "rage", "furious", "annoyed"],
  surprised: ["surprised", "surprise", "shock", "shocked", "wow"],
  embarrassed: ["embarrassed", "embarrassment", "blush", "shy"],
  neutral: ["neutral", "normal", "default"]
};

const rules = [
  ["embarrassed", /\b(embarrassed|embarrassing|blush(?:ing)?|shy|awkward)\b/gi],
  ["angry", /\b(angry|furious|annoyed|frustrated|hate|mad|rage)\b/gi],
  ["sad", /\b(sad|cry(?:ing)?|sorry|miss|lonely|heartbroken|unhappy|disappointed)\b/gi],
  ["surprised", /\b(wow|whoa|omg|surpris(?:e|ed|ing)|shocked|unbelievable)\b/gi],
  ["happy", /\b(happy|glad|love|great|awesome|thanks|thank you|yay|haha|lol|excited|wonderful)\b/gi]
];

export function detectEmotion(text) {
  let emotion = "neutral";
  let best = 0;
  for (const [candidate, pattern] of rules) {
    const matches = [...text.matchAll(pattern)];
    const score = matches.filter(match => !/\b(?:not|never|no|don't|isn't|wasn't)\s+(?:really\s+|very\s+)?$/i
      .test(text.slice(Math.max(0, match.index - 25), match.index))).length;
    if (score > best) {
      best = score;
      emotion = candidate;
    }
  }
  return emotion;
}

export function suggestMappings(expressions) {
  return Object.fromEntries(Object.entries(emotions).map(([emotion, aliases]) => {
    const match = expressions.find(expression => {
      const words = expression.name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/);
      return aliases.some(alias => words.includes(alias));
    });
    return [emotion, match?.file ?? ""];
  }));
}

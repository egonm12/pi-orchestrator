export default async ({ answer }: { workdir: string; answer: string }) => ({ pass: /^\s*3\s*$/.test(answer), details: "Answer must be the default retry limit: 3" });

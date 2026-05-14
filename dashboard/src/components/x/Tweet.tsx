
export type TweetData = {
  n: number;
  body: string;
  count: number; // chars in body
  meta?: string; // optional right-side meta (e.g. "image: pipeline.png" / "cta tweet")
};

export function Tweet({ tweet }: { tweet: TweetData }) {
  return (
    <div className="bg-surface-2 border border-border-soft p-3 mb-2 relative">
      <div className="absolute top-2 left-2 bg-accent text-accent-fg w-[22px] h-[22px] flex items-center justify-center font-mono text-[11px] font-bold border-2 border-ink">
        {tweet.n}
      </div>
      <div className="text-xs leading-relaxed pl-[26px] text-ink">
        {tweet.body}
      </div>
      <div className="font-mono text-[10px] text-ink-mute mt-1.5 pl-[26px] flex justify-between">
        <span>{tweet.count} / 280</span>
        {tweet.meta ? <span>{tweet.meta}</span> : null}
      </div>
    </div>
  );
}

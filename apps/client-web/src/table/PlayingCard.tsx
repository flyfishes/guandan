import type { CardDto } from "@guandan/protocol";
import type { CSSProperties, ReactNode } from "react";

export function PlayingCard({
  card,
  small = false,
  className = "",
  style,
  onClick,
  title,
  children,
}: {
  card: CardDto;
  small?: boolean;
  className?: string;
  style?: CSSProperties;
  onClick?: (e: { detail: number; stopPropagation?: () => void }) => void;
  title?: string;
  children?: ReactNode;
}) {
  const red = card.suit === 0 || card.suit === 2;
  const joker = card.rank >= 15;
  return (
    <div
      className={`card ${red ? "red" : ""} ${card.isWild ? "wild" : ""} ${small ? "small" : ""} ${joker ? "joker" : ""} ${className}`}
      style={style}
      onClick={onClick}
      title={title}
      data-card-id={card.id}
      data-testid={`card-${card.id}`}
      role={onClick ? "button" : undefined}
    >
      {joker ? (
        <>
          <div className="corner">
            <span>🃏</span>
          </div>
          <div className="center">{card.rank === 16 ? "大王" : "小王"}</div>
        </>
      ) : (
        <>
          <div className="corner">
            <span>{card.rank === 14 ? "A" : card.rank === 13 ? "K" : card.rank === 12 ? "Q" : card.rank === 11 ? "J" : card.rank}</span>
            <span className="suit">{["♦", "♣", "♥", "♠"][card.suit]}</span>
          </div>
          <div className="center">{["♦", "♣", "♥", "♠"][card.suit]}</div>
        </>
      )}
      {card.isWild && <span className="badge">配</span>}
      {children}
    </div>
  );
}

export function CardRow({ cards, small = true }: { cards: CardDto[]; small?: boolean }) {
  return (
    <>
      {cards.map((c) => (
        <PlayingCard key={c.id} card={c} small={small} />
      ))}
    </>
  );
}

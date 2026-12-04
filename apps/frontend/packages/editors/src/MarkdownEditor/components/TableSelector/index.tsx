import { cn } from "@repo/shared";
import { useState } from "react";

interface TableSelectorProps {
  onSelect: (rows: number, cols: number) => void;
  className?: string;
}

const MAX_ROWS = 9;
const MAX_COLS = 9;

export const TableSelector = ({ onSelect, className }: TableSelectorProps) => {
  const [activeRow, setActiveRow] = useState(0);
  const [activeCol, setActiveCol] = useState(0);

  const handleMouseMove = (row: number, col: number) => {
    setActiveRow(row);
    setActiveCol(col);
  };

  const handleMouseLeave = () => {
    setActiveRow(0);
    setActiveCol(0);
  };

  return (
    <div className={cn("min-w-[200px] rounded-lg border bg-popover p-2 shadow-md", className)}>
      <div className="mb-2 flex items-center justify-between px-1 text-xs font-medium text-muted-foreground">
        <span>插入表格</span>
        <span aria-live="polite">{activeRow > 0 ? `${activeRow} x ${activeCol}` : ""}</span>
      </div>
      <div
        role="grid"
        tabIndex={0}
        aria-label="表格尺寸"
        aria-rowcount={MAX_ROWS}
        aria-colcount={MAX_COLS}
        aria-activedescendant={activeRow > 0 ? `table-size-${activeRow}-${activeCol}` : undefined}
        className="grid select-none gap-1 px-1"
        style={{ gridTemplateColumns: `repeat(${MAX_COLS}, 1fr)` }}
        onMouseLeave={handleMouseLeave}
        onFocus={() => {
          if (activeRow === 0) {
            setActiveRow(1);
            setActiveCol(1);
          }
        }}
        onKeyDown={(event) => {
          let row = activeRow || 1;
          let col = activeCol || 1;
          if (event.key === "ArrowUp") row = Math.max(1, row - 1);
          else if (event.key === "ArrowDown") row = Math.min(MAX_ROWS, row + 1);
          else if (event.key === "ArrowLeft") col = Math.max(1, col - 1);
          else if (event.key === "ArrowRight") col = Math.min(MAX_COLS, col + 1);
          else if (event.key === "Home") col = 1;
          else if (event.key === "End") col = MAX_COLS;
          else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelect(row, col);
            return;
          } else return;
          event.preventDefault();
          setActiveRow(row);
          setActiveCol(col);
        }}
      >
        {Array.from({ length: MAX_ROWS }, (_, rowIndex) => {
          const row = rowIndex + 1;
          return (
            <div key={row} role="row" className="contents">
              {Array.from({ length: MAX_COLS }, (_, colIndex) => {
                const col = colIndex + 1;
                const isActive = row <= activeRow && col <= activeCol;
                return (
                  <div
                    id={`table-size-${row}-${col}`}
                    key={col}
                    role="gridcell"
                    aria-label={`${row} 行 ${col} 列`}
                    aria-selected={row === activeRow && col === activeCol}
                    className={cn(
                      "relative size-4 cursor-pointer rounded-[2px] border bg-background transition-all hover:z-10 hover:scale-110 hover:border-ring",
                      isActive && "border-foreground bg-accent ring-1 ring-foreground",
                    )}
                    onMouseEnter={() => handleMouseMove(row, col)}
                    onClick={() => onSelect(row, col)}
                  />
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
};

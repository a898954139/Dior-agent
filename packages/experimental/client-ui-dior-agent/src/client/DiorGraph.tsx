/** Node/dependency DAG view with the execution frontier highlighted. */

import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { DiorNodeId } from '@deepseek-ai/dsh-experimental-dior-contracts'
import { buildGraphEdges, graphColumns, type DiorNodeCard } from './graph.ts'
import css from './DiorGraph.module.css'

/** Cards and translated copy supplied by the board owner. */
export interface DiorGraphProps extends PropsLocale<'dior-agent'> {
  readonly cards: readonly DiorNodeCard[]
}

/** Layout constants; the SVG scales to its container through `viewBox`. */
const COLUMN_WIDTH = 200
const ROW_HEIGHT = 84
const NODE_WIDTH = 156
const NODE_HEIGHT = 48
const MARGIN = 16

interface Placement {
  readonly x: number
  readonly y: number
}

function placements(columns: readonly (readonly DiorNodeCard[])[]): ReadonlyMap<DiorNodeId, Placement> {
  const placed = new Map<DiorNodeId, Placement>()
  columns.forEach((column, depth) => {
    column.forEach((card, row) => {
      placed.set(card.spec.id, {
        x: MARGIN + depth * COLUMN_WIDTH,
        y: MARGIN + row * ROW_HEIGHT,
      })
    })
  })
  return placed
}

/**
 * Render the outer DAG: one column per dependency depth, one box per node, and
 * one line per `dependsOn` edge. Frontier nodes and the edges feeding them
 * carry a distinct class so a reader can see where execution is right now.
 */
export function DiorGraph({ cards, t }: DiorGraphProps): ReactNode {
  if (cards.length === 0) {
    return (
      <section className={css.root} aria-label={t('dag.aria')}>
        <h2 className={css.title}>{t('dag.title')}</h2>
        <p className={css.empty}>{t('dag.empty')}</p>
      </section>
    )
  }
  const columns = graphColumns(cards)
  const edges = buildGraphEdges(cards)
  const placed = placements(columns)
  const rows = Math.max(...columns.map(column => column.length))
  const width = MARGIN * 2 + (columns.length - 1) * COLUMN_WIDTH + NODE_WIDTH
  const height = MARGIN * 2 + (rows - 1) * ROW_HEIGHT + NODE_HEIGHT

  return (
    <section className={css.root} aria-label={t('dag.aria')}>
      <h2 className={css.title}>{t('dag.title')}</h2>
      <div className={css.canvas}>
        <svg
          className={css.svg}
          viewBox={`0 0 ${width} ${height}`}
          width={width}
          height={height}
          role="img"
          aria-label={t('dag.aria')}
        >
          <g className={css.edges}>
            {edges.map((edge) => {
              const from = placed.get(edge.from)
              const to = placed.get(edge.to)
              /* v8 ignore next -- buildGraphEdges only emits edges whose endpoints
               * are both present cards, and every present card is placed. */
              if (from === undefined || to === undefined) return null
              return (
                <line
                  key={`${edge.from}->${edge.to}`}
                  className={edge.frontier ? css.edgeFrontier : css.edge}
                  data-testid={`dior-edge-${edge.from}-${edge.to}`}
                  x1={from.x + NODE_WIDTH}
                  y1={from.y + NODE_HEIGHT / 2}
                  x2={to.x}
                  y2={to.y + NODE_HEIGHT / 2}
                >
                  <title>{t('dag.edge', { from: edge.from, to: edge.to })}</title>
                </line>
              )
            })}
          </g>
          <g className={css.nodes}>
            {cards.map((card) => {
              const spot = placed.get(card.spec.id)
              /* v8 ignore next -- every card is placed by placements(), which walks the same card list. */
              if (spot === undefined) return null
              return (
                <g key={card.spec.id} data-testid={`dior-graph-node-${card.spec.id}`}>
                  <rect
                    className={card.frontier ? css.nodeFrontier : css.node}
                    x={spot.x}
                    y={spot.y}
                    width={NODE_WIDTH}
                    height={NODE_HEIGHT}
                    rx={8}
                  />
                  <text className={css.nodeTitle} x={spot.x + 10} y={spot.y + 20}>{card.spec.title}</text>
                  <text className={css.nodeMeta} x={spot.x + 10} y={spot.y + 36}>{t(`status.${card.node.status}`)}</text>
                </g>
              )
            })}
          </g>
        </svg>
      </div>
      <ul className={css.legend}>
        {cards.filter(card => card.frontier).map(card => (
          <li key={card.spec.id} className={css.frontierItem} data-testid={`dior-frontier-${card.spec.id}`}>
            {t('dag.frontier')}
            <span className={css.frontierNode}>{card.spec.title}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

import type { Metadata } from "next";

/**
 * Иконка сайта: одна для поисковиков, две для вкладки браузера.
 *
 * В разметке только универсальная — белый знак на тёмной плитке (её собирает
 * scripts/generate-icons.mjs). Поисковик хранит одну картинку на сайт и тему
 * человека не знает, а Яндекс из нескольких объявленных берёт любую. Пока здесь
 * стояли чёрная и белая с `media`, он взял чёрную, и в тёмной выдаче логотип
 * исчезал, а Google положил её на белый круг. Возвращать `media` сюда нельзя.
 */
export const SITE_ICONS: Metadata["icons"] = {
  icon: [
    { url: "/favicon.ico", sizes: "48x48" },
    { url: "/favicon-120.png", type: "image/png", sizes: "120x120" },
  ],
  apple: { url: "/apple-touch-icon.png", sizes: "180x180" },
};

/**
 * Знак без плитки во вкладке: чёрный на светлой теме, белый на тёмной, со сменой на ходу.
 * Ставит его скрипт, а не разметка, чтобы роботы этих двух картинок не видели.
 * `sizes="any"` у SVG сильнее растровых размеров, поэтому браузер берёт его. Без скрипта
 * остаётся универсальная, она читается на любой теме.
 */
const script = `(function(){try{var m=matchMedia("(prefers-color-scheme: dark)"),l=document.createElement("link");l.rel="icon";l.type="image/svg+xml";l.setAttribute("sizes","any");function s(){l.href=m.matches?"/tab-icon-dark.svg":"/tab-icon-light.svg"}s();document.head.appendChild(l);m.addEventListener("change",s)}catch(e){}})();`;

export function TabIcon() {
  return <script dangerouslySetInnerHTML={{ __html: script }} />;
}

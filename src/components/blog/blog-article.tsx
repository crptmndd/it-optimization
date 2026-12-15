"use client";

import Image from "next/image";
import Link from "next/link";
import { useTranslations } from "next-intl";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  Clock,
  Sparkles,
} from "lucide-react";
import { Reveal, StaggerReveal } from "@/components/animations/reveal";
import { ContactSection } from "@/components/sections/contact-section";
import { ServiceCard } from "@/components/sections/service-card";
// Из types, а не из @/lib/blog: тот тянет за собой репозиторий с текстами
// всех статей и их переводами, и всё это уехало бы в браузер.
import { formatPostDate, type BlogPost } from "@/lib/blog/types";
import { cn, typographicNbsp } from "@/lib/utils";
import { usePaths } from "@/i18n/use-paths";

export function BlogArticle({
  post,
  related,
}: {
  post: BlogPost;
  /** Остальные статьи блога — блок «Читайте также». */
  related: BlogPost[];
}) {
  const t = useTranslations("blog");
  const paths = usePaths();

  const { cover, sections, takeaways } = post;
  // Услуги, о которых статья, теперь свойство самой статьи: связь правится в
  // панели, а не двумя картами в константах.
  const services = post.services;

  return (
    <>
      <article className="surface-light relative overflow-hidden pt-36 pb-8 md:pt-44 md:pb-12">
        <div className="container-premium relative z-10">
          <nav aria-label="breadcrumb" className="mb-10">
            <ol className="text-foreground/50 flex flex-wrap items-center gap-2 text-sm">
              <li>
                <a
                  href={paths.home}
                  className="hover:text-foreground cursor-pointer transition-colors"
                >
                  {t("breadcrumbHome")}
                </a>
              </li>
              <ChevronRight className="text-foreground/30 h-4 w-4" aria-hidden="true" />
              <li>
                <Link
                  href={paths.blog}
                  className="hover:text-foreground cursor-pointer transition-colors"
                >
                  {t("breadcrumb")}
                </Link>
              </li>
              <ChevronRight className="text-foreground/30 h-4 w-4" aria-hidden="true" />
              <li aria-current="page" className="text-foreground/80">
                {post.category}
              </li>
            </ol>
          </nav>

          <div className="mx-auto max-w-4xl">
            <Reveal>
              <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
                <span className="border-border bg-muted text-foreground rounded-full border px-3 py-1 text-xs font-medium tracking-[0.12em] uppercase">
                  {post.category}
                </span>
                {/* Дата и время чтения — одна неразрывная группа: рядом с длинной
                    рубрикой на телефоне каждая из них рвалась на две строки. */}
                <span className="inline-flex items-center gap-3 whitespace-nowrap">
                  <span>{formatPostDate(post.publishedAt, paths.locale)}</span>
                  <span className="text-border">•</span>
                  <span className="inline-flex items-center gap-1.5">
                    <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                    {t("readingTime", { minutes: post.readingTime })}
                  </span>
                </span>
              </div>
            </Reveal>
            <Reveal delay={0.05}>
              <h1 className="heading-display heading-article mt-6">
                {typographicNbsp(post.title)}
              </h1>
            </Reveal>
            <Reveal delay={0.1}>
              <p className="body-large text-muted-foreground mt-8">{post.lead}</p>
            </Reveal>
          </div>

          {cover && (
            <Reveal delay={0.15}>
              {/* Обложки статей сгенерированы нейросетью — честнее сказать об
                  этом прямо под картинкой, чем оставить читателя гадать. */}
              <figure className="mx-auto mt-12 w-full max-w-5xl">
                <div className="border-border bg-surface relative aspect-[16/9] w-full overflow-hidden rounded-2xl border">
                  <Image
                    src={cover}
                    alt={post.title}
                    fill
                    sizes="(max-width: 896px) 100vw, 896px"
                    className="object-cover"
                    priority
                  />
                </div>
                <figcaption className="text-muted-foreground mt-3 flex items-center gap-1.5 text-sm">
                  <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  {t("coverAiNote")}
                </figcaption>
              </figure>
            </Reveal>
          )}
        </div>
      </article>

      <div className="surface-light section-padding pt-8 md:pt-12">
        <div className="container-premium">
          <div className="mx-auto max-w-4xl">
            {/* Table of contents */}
            <Reveal>
              <nav
                aria-label={t("tocTitle")}
                className="border-border bg-muted/40 mb-14 rounded-2xl border p-6 md:p-8"
              >
                <p className="text-muted-foreground text-xs font-semibold tracking-[0.16em] uppercase">
                  {t("tocTitle")}
                </p>
                <ol className="mt-4 flex flex-col gap-2.5">
                  {sections.map((section, index) => (
                    <li key={section.heading}>
                      <a
                        href={`#section-${index}`}
                        className="group text-foreground/80 hover:text-accent-foreground inline-flex items-start gap-3 text-base transition-colors duration-300"
                      >
                        <span className="text-muted-foreground group-hover:text-accent-foreground mt-0.5 text-sm font-semibold transition-colors duration-300">
                          {String(index + 1).padStart(2, "0")}
                        </span>
                        <span className="group-hover:border-accent border-b border-transparent transition-colors duration-300">
                          {section.heading}
                        </span>
                      </a>
                    </li>
                  ))}
                </ol>
              </nav>
            </Reveal>

            {/* Body */}
            <div className="flex flex-col gap-12">
              {sections.map((section, index) => (
                <Reveal key={section.heading}>
                  <section id={`section-${index}`} className="scroll-mt-28">
                    <h2 className="heading-section heading-article-section text-foreground">
                      {section.heading}
                    </h2>
                    <div className="mt-6 flex flex-col gap-5">
                      {section.body.map((paragraph, i) => (
                        <p key={i} className="body-large text-muted-foreground">
                          {paragraph}
                        </p>
                      ))}
                    </div>
                  </section>
                </Reveal>
              ))}
            </div>

            {/* Takeaways */}
            {takeaways.length > 0 && (
              <Reveal>
                <div className="border-accent-border bg-accent-muted mt-16 rounded-2xl border p-8 md:p-10">
                  <h2 className="heading-subsection text-foreground">
                    {t("takeawaysTitle")}
                  </h2>
                  <ul className="mt-6 flex flex-col gap-4">
                    {takeaways.map((item) => (
                      <li key={item} className="flex items-start gap-3">
                        <span className="bg-accent text-accent-foreground mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full">
                          <Check className="h-3.5 w-3.5" />
                        </span>
                        <span className="body-base text-foreground">{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </Reveal>
            )}

            <div className="mt-14">
              <Link
                href={paths.blog}
                className="text-foreground hover:text-accent-foreground inline-flex items-center gap-2 text-base font-medium transition-colors"
              >
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                {t("backToList")}
              </Link>
            </div>
          </div>
        </div>
      </div>

      {/* Услуги по теме статьи — коммерческий выход из информационного текста.
          Стоит перед «Читайте также» намеренно: тот блок уводит глубже в блог,
          и если поставить его первым, до услуг читатель уже не доберётся. */}
      {services.length > 0 && (
        <section className="surface-light section-padding border-border border-t pt-16 md:pt-20">
          <div className="container-premium">
            <Reveal>
              <h2 className="heading-section">{t("servicesTitle")}</h2>
            </Reveal>
            <Reveal delay={0.05}>
              <p className="body-base text-muted-foreground mt-6 max-w-2xl">
                {t("servicesSubtitle")}
              </p>
            </Reveal>
            <StaggerReveal
              className={cn(
                "mt-12 grid gap-6 md:gap-8",
                services.length === 1
                  ? "max-w-md"
                  : services.length === 2
                    ? "md:grid-cols-2"
                    : "md:grid-cols-2 xl:grid-cols-3",
              )}
            >
              {services.map((key, index) => (
                <div key={key} className="h-full">
                  <ServiceCard serviceKey={key} index={index} />
                </div>
              ))}
            </StaggerReveal>
          </div>
        </section>
      )}

      {/* Related posts */}
      {related.length > 0 && (
        <section className="surface-light section-padding border-border border-t pt-16 md:pt-20">
          <div className="container-premium">
            <Reveal>
              <h2 className="heading-section">{t("relatedTitle")}</h2>
            </Reveal>
            <StaggerReveal className="mt-12 grid grid-cols-1 gap-8 md:grid-cols-2">
              {related.map((item) => (
                <div key={item.slug} className="h-full">
                  <Link
                    href={paths.post(item.slug)}
                    className="group border-border bg-background hover:border-accent focus-visible:outline-accent flex h-full gap-5 rounded-2xl border p-5 transition-[border-color,box-shadow] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] hover:shadow-[0_0_38px_rgba(180,224,45,0.22)] focus-visible:outline-2 focus-visible:outline-offset-2"
                  >
                    <div className="bg-surface relative aspect-square w-28 shrink-0 overflow-hidden rounded-xl">
                      <Image
                        src={item.cover}
                        alt={item.title}
                        fill
                        sizes="112px"
                        className="object-cover transition-transform duration-[900ms] ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:scale-[1.08] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
                      />
                    </div>
                    <div className="flex flex-col justify-center">
                      <span className="text-muted-foreground text-xs font-medium tracking-[0.12em] uppercase">
                        {item.category}
                      </span>
                      <h3 className="text-foreground mt-2 text-lg font-semibold">
                        {item.title}
                      </h3>
                      <span className="text-foreground mt-3 inline-flex items-center gap-1.5 text-sm font-medium">
                        <span className="relative">
                          {t("readMore")}
                          <span
                            aria-hidden="true"
                            className="absolute -bottom-0.5 left-0 h-px w-full origin-left scale-x-0 bg-current transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:scale-x-100 motion-reduce:transition-none"
                          />
                        </span>
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      </span>
                    </div>
                  </Link>
                </div>
              ))}
            </StaggerReveal>
          </div>
        </section>
      )}

      <ContactSection />
    </>
  );
}

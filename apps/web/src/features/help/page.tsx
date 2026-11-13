import Image from "next/image";
import { ArrowDown, ArrowDownRight } from "lucide-react";
import { Button } from "@/components/controls/button";
import { ArtDirectedImage } from "@/components/imagery/art-directed-image";
import { PublicFooter } from "@/components/public/footer";
import { PublicHeader } from "@/components/public/header";
import { getPublicLabels } from "@/components/public/labels";
import { Link } from "@/localization/navigation";
import type { Locale } from "@/localization/routing";
import type { AboutMessages } from "@/features/about/messages";
import { FaqSearch } from "./faq-search";
import { GuideDisclosure } from "./guide-disclosure";
import type { HelpMessages } from "./messages";
import styles from "./help.module.css";

const heroSizes = [
  "(max-width: 355px) calc(100vw - 2rem)",
  "(max-width: 650px) calc(100vw - 2.5rem)",
  "(max-width: 670px) 92vw",
  "min(27rem, 38.64vw)",
].join(", ");

const tasks = [
  { id: "answers", target: "help-questions" },
  { id: "account", target: "help-account" },
  { id: "case", target: "help-case" },
] as const;

export function HelpPage({ locale, messages, location }: {
  locale: Locale;
  messages: HelpMessages;
  location: Pick<AboutMessages["Location"], "appointmentNote" | "addressLines">;
}) {
  const labels = getPublicLabels(locale);
  const { Intro, Tasks, Questions, Guides, Contact } = messages;
  const howItWorksHref = "/#welcome-begin";

  return (
    <div className="public-page">
      <a className="jambo-finance-skip-navigation sr-only z-50 rounded-md bg-background text-foreground focus:outline-2 focus:outline-offset-2 focus:outline-ring" href="#help-heading">
        {labels.footer.Accessibility.skipToContent}
      </a>
      <PublicHeader currentLocale={locale} currentPage="help" labels={labels.header} appearance="surface" howItWorksHref={`/${locale}#welcome-begin`} />
      <main className={styles.main} aria-labelledby="help-heading">
        <section className={styles.opening} aria-labelledby="help-heading">
          <div className={`${styles.wrap} ${styles.openingGrid}`}>
            <div className={styles.intro}>
              <div>
                <h1 id="help-heading" tabIndex={-1}>{Intro.heading}</h1>
                <p>{Intro.description}</p>
              </div>
              <Button asChild>
                <a href="#help-contact">{Contact.heading}<ArrowDown aria-hidden="true" /></a>
              </Button>
            </div>
            <ul className={styles.tasks} role="list">
              {tasks.map(({ id, target }) => (
                <li key={id}>
                  <a href={`#${target}`} className={`${styles.task} support-glass support-glass-reading`}>
                    <strong>{Tasks[id].label}</strong>
                    <span>{Tasks[id].description}</span>
                    <ArrowDownRight aria-hidden="true" className={styles.taskArrow} size={18} />
                  </a>
                </li>
              ))}
            </ul>
            <ArtDirectedImage
              alt={messages.HeroImageAlt}
              className={styles.heroImage}
              sizes={heroSizes}
              phone={{ src: "/images/help/finding-an-answer-phone.jpg", width: 1120, height: 560 }}
              wide={{ src: "/images/help/finding-an-answer-wide.jpg", width: 1200, height: 800 }}
              wideFrom={671}
              quality={75}
              loading="eager"
              fetchPriority="high"
            />
          </div>
        </section>

        <div className={`${styles.wrap} ${styles.reading}`}>
          <section aria-labelledby="help-questions">
            <h2 id="help-questions" tabIndex={-1}>{Questions.heading}</h2>
            <FaqSearch
              key={locale}
              locale={locale}
              labels={Questions.search}
              contactLabel={Contact.heading}
              featured={[Questions.service, Questions.account, Questions.privacy]}
              additional={Object.values(Questions.additional)}
            />
          </section>

          <section aria-labelledby="help-guides">
            <h2 id="help-guides">{Guides.heading}</h2>
            <div className={styles.guides}>
              <GuideDisclosure heading={Guides.preparation.heading} photo="preparation">
                <p>{Guides.preparation.description}</p>
                <Link className={styles.textLink} href={howItWorksHref} locale={locale} prefetch={false}>{labels.header.howItWorks}</Link>
              </GuideDisclosure>
              <GuideDisclosure heading={Guides.documents.heading} photo="documents">
                <p>{Guides.documents.description}</p>
                <a className={styles.textLink} href="#help-case">{Contact.case.heading}</a>
              </GuideDisclosure>
              <GuideDisclosure heading={Guides.requests.heading} photo="return-request">
                <dl className={styles.guidePaths}>
                  {Object.values(Guides.requests.paths).map(({ heading, description }) => (
                    <div key={heading}>
                      <dt>{heading}</dt>
                      <dd>{description}</dd>
                    </div>
                  ))}
                </dl>
                <p>{Guides.requests.followUp}</p>
                <Link className={styles.textLink} href="/account/support" locale={locale} prefetch={false}>{Contact.account.accountAction}</Link>
              </GuideDisclosure>
              <GuideDisclosure heading={Guides.writeRequest.heading} photo="write-request">
                <ol className={styles.guideSteps}>
                  {Object.values(Guides.writeRequest.steps).map(step => <li key={step}>{step}</li>)}
                </ol>
                <a className={styles.textLink} href="#help-account">{Contact.account.heading}</a>
              </GuideDisclosure>
            </div>
          </section>
        </div>

        <section className={styles.contact} aria-labelledby="help-contact">
          <div className={styles.wrap}>
            <h2 id="help-contact" tabIndex={-1}>{Contact.heading}</h2>
            <div className={styles.contactItems}>
              <article aria-labelledby="help-account" className={`${styles.accountContact} support-glass support-glass-reading`}>
                <h3 id="help-account" tabIndex={-1}>{Contact.account.heading}</h3>
                <p>{Contact.account.description}</p>
                <ul role="list" className={styles.contactLinks}>
                  <li><Link className={styles.textLink} href="/support" locale={locale} prefetch={false}>{Contact.account.guestAction}</Link></li>
                  <li><Link className={styles.textLink} href="/account/support" locale={locale} prefetch={false}>{Contact.account.accountAction}</Link></li>
                </ul>
                <Image className={styles.verificationArt} src="/images/journey/sage-verify-480.avif" width={480} height={320} sizes="8.5625rem" quality={90} fetchPriority="low" alt="" />
              </article>
              <article aria-labelledby="help-case">
                <h3 id="help-case" tabIndex={-1}>{Contact.case.heading}</h3>
                <p>{Contact.case.description}</p>
                <Link className={styles.textLink} href="/dashboard" locale={locale} prefetch={false}>{Contact.case.action}</Link>
              </article>
              <article>
                <h3>{Contact.location.heading}</h3>
                <p>{location.appointmentNote}</p>
                <address>{location.addressLines.map(line => <span key={line}>{line}</span>)}</address>
                <Link className={styles.textLink} href="/about#about-location" locale={locale} prefetch={false}>{Contact.location.action}</Link>
              </article>
            </div>
          </div>
        </section>
      </main>
      <PublicFooter labels={labels.footer} currentLocale={locale} currentPage="help" homeLabel={labels.header.home} navigation={labels.navigation} homeHref={`/${locale}`} />
    </div>
  );
}

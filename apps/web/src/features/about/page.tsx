import { Button } from "@/components/controls/button";
import { PublicFooter } from "@/components/public/footer";
import { PublicHeader } from "@/components/public/header";
import { getPublicLabels } from "@/components/public/labels";
import { Link } from "@/localization/navigation";
import type { Locale } from "@/localization/routing";
import { AboutHeroImage } from "./hero-image";
import { LocationMap } from "./location-map";
import type { AboutMessages } from "./messages";
import styles from "./about.module.css";

function HowItWorksLink({ locale, label }: { locale: Locale; label: string }) {
  return (
    <Button asChild className={styles.primaryAction}>
      <Link href="/#welcome-begin" locale={locale} prefetch={false}>
        {label}
        <svg className={styles.actionIcon} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          <path d="M7 17 17 7M7 7h10v10" />
        </svg>
      </Link>
    </Button>
  );
}

export function AboutPage({ locale, messages }: { locale: Locale; messages: AboutMessages }) {
  const labels = getPublicLabels(locale);

  return (
    <div className={`public-page ${styles.page}`}>
      <a className="jambo-finance-skip-navigation sr-only z-50 rounded-md bg-background text-foreground focus:outline-2 focus:outline-offset-2 focus:outline-ring" href="#about-heading">
        {labels.footer.Accessibility.skipToContent}
      </a>
      <PublicHeader currentLocale={locale} currentPage="about" labels={labels.header} appearance="surface" howItWorksHref={`/${locale}#welcome-begin`} />
      <main className={styles.main} aria-labelledby="about-heading">
        <section className={styles.hero}>
          <div className={styles.wrap}>
            <div className={styles.heroTitle}>
              <h1 id="about-heading" tabIndex={-1}>{messages.Hero.headline}</h1>
              <AboutHeroImage
                alt={messages.HeroImageAlt}
                className={styles.heroImage}
                sizes="(max-width:355px) calc(100vw - 32px), (max-width:600px) calc(100vw - 40px), (max-width:900px) calc(42.5vw - 34px), (max-width:1180px) calc(40vw - 46px), 426px"
              />
            </div>
            <div className={styles.heroIntro}>
              <p>{messages.Hero.supporting}</p>
              <div className={styles.actions}>
                <HowItWorksLink locale={locale} label={messages.Actions.howItWorks} />
                <a className={styles.storyLink} href="#our-story">{messages.Actions.ourStory}</a>
              </div>
            </div>
          </div>
        </section>

        <section className={styles.section} aria-labelledby="our-story">
          <div className={`${styles.wrap} ${styles.story}`}>
            <h2 id="our-story">{messages.Story.heading}</h2>
            <div className={styles.copyStack}>
              {messages.Story.paragraphs.map(paragraph => <p key={paragraph}>{paragraph}</p>)}
            </div>
          </div>
        </section>

        <section className={`${styles.section} ${styles.founderSection}`} aria-labelledby="about-founders">
          <div className={styles.wrap}>
            <h2 className={styles.sectionTitle} id="about-founders">{messages.Founders.heading}</h2>
            <p>{messages.Founders.experience}</p>
            <ul className={styles.founders}>
              {messages.Founders.people.map(person => (
                <li key={person.name}>
                  <h3>{person.name}</h3>
                  <p>{person.role}</p>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className={styles.section} aria-labelledby="about-services">
          <div className={`${styles.wrap} ${styles.services}`}>
            <h2 id="about-services">{messages.Services.heading}</h2>
            <p className={styles.servicesIntro}>{messages.Services.intro}</p>
            <div className={styles.serviceList}>
              {messages.Services.items.map(service => (
                <article className={styles.service} key={service.id}>
                  <h3>{service.heading}</h3>
                  <p>{service.copy}</p>
                </article>
              ))}
            </div>
            <div className={styles.forms}>
              <h3>{messages.Services.formContext.label}</h3>
              <ul>{messages.Services.formContext.forms.map(form => <li key={form}>{form}</li>)}</ul>
            </div>
            <p className={styles.scopeNote}>{messages.Services.scopeNote}</p>
          </div>
        </section>

        <section className={`${styles.section} ${styles.locationSection}`} aria-labelledby="about-location">
          <div className={`${styles.wrap} ${styles.location}`}>
            <div>
              <h2 id="about-location">{messages.Location.heading}</h2>
              <div className={styles.locationCopy}>
                <p>{messages.Location.copy}</p>
                <p>{messages.Location.appointmentNote}</p>
              </div>
              <address className={styles.address}>
                <strong>{messages.Location.addressLabel}</strong>
                {messages.Location.addressLines.map(line => <span key={line}>{line}</span>)}
              </address>
            </div>
            <figure>
              <LocationMap className={styles.map} />
              <figcaption className={styles.mapCaption}>
                <span>{messages.Location.mapApproximateLabel}</span>
                <span>{messages.Location.mapArea}</span>
              </figcaption>
            </figure>
          </div>
        </section>

        <section className={styles.section} aria-labelledby="about-next-step">
          <div className={`${styles.wrap} ${styles.closing}`}>
            <div>
              <h2 id="about-next-step">{messages.Closing.heading}</h2>
              <p>{messages.Closing.copy}</p>
            </div>
            <HowItWorksLink locale={locale} label={messages.Actions.howItWorks} />
          </div>
        </section>
      </main>
      <PublicFooter className={styles.footer} labels={labels.footer} currentLocale={locale} currentPage="about" homeLabel={labels.header.home} navigation={labels.navigation} homeHref={`/${locale}`} />
    </div>
  );
}

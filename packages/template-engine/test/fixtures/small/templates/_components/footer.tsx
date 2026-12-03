import { Link, Section, Text } from "@react-email/components";

export function Footer({ unsubscribeUrl }: { unsubscribeUrl?: string }) {
  return (
    <Section>
      <Text>
        <Link href={unsubscribeUrl}>Unsubscribe</Link>
      </Text>
    </Section>
  );
}

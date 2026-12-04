import {
  Body,
  Button,
  Container,
  Head,
  Hr,
  Html,
  Section,
  Tailwind,
  Text,
} from "@react-email/components";
import { Footer } from "./_components/footer";

export const subject = "Hello {{firstName}}";
export const emailType = "transactional" as const;
export const previewText = "A small fixture";
export const testData = {
  firstName: "Ada",
  unsubscribeUrl: "https://x.test/u",
};

const items = ["one", "two"];

type Props = {
  firstName?: string;
  showExtra?: string;
  unsubscribeUrl?: string;
};

export default function Sample({
  firstName,
  showExtra,
  unsubscribeUrl,
}: Props) {
  return (
    <Html>
      <Head />
      <Tailwind>
        <Body className="bg-white">
          <Container>
            <Text className="m-0 text-base text-gray-600">
              {"{{#if firstName}}Hey {{firstName}},{{else}}Hey there,{{/if}}"}
            </Text>
            <Text className="m-0 mb-5 text-base leading-relaxed text-gray-600">
              Templates are the building blocks of Wraps. Use them in broadcasts
              to reach your audience, in workflows to automate sequences, or via
              the API for transactional emails.
            </Text>
            <Hr />
            <div style={{ backgroundColor: "#dbeafe", padding: "16px" }}>
              <Text>Inline styled</Text>
            </div>
            <Section className="my-7 text-center">
              <Button
                className="rounded-md bg-[#2563eb] px-6 py-3 text-white"
                href="https://app.wraps.dev"
              >
                Open the dashboard
              </Button>
            </Section>
            <Section>
              {items.map((item) => (
                <Text key={item}>{item}</Text>
              ))}
              {showExtra && <Text>Extra</Text>}
            </Section>
            <Text>Hi {firstName}</Text>
          </Container>
          <Footer unsubscribeUrl={unsubscribeUrl} />
        </Body>
      </Tailwind>
    </Html>
  );
}

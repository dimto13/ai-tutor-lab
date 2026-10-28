export interface TutorDataCategoryDescription {
  id: string;
  title: string;
  stored: string;
  storage: string;
  recipients: string;
  retention: string;
}

/**
 * Privacy description for the beta tutor path.
 *
 * Keep this independent from policy claims such as legal basis or transfer mechanism.
 * Those belong to #451 after their acceptance evidence exists.
 */
export const tutorDataCategory = {
  id: "tutor",
  title: "KI-Tutor",
  stored:
    "Bei einer Tutor-Frage werden deine Frage, bis zu sechs vorherige Nachrichten desselben Chats sowie der Szenario- und Schrittkontext verarbeitet. Programmcode wird nicht an den Tutor übermittelt. Frage- und Antworttexte werden nicht in den operativen Logs gespeichert; dort werden nur technische Angaben wie Request-ID, Route und Status protokolliert.",
  storage:
    "Für Relay und Befehlsübermittlung wird Cloud-Infrastruktur des Anbieters in den USA verwendet. Der NAS-Rotator leitet Tutor-Anfragen zur Modellinferenz an Ollama Cloud weiter. Die Verarbeitung erfolgt damit auch außerhalb der eigenen Tutor-Infrastruktur.",
  recipients:
    "Empfänger sind die für Relay und Befehlsübermittlung eingesetzten Cloud-Dienste sowie die eigene Tutor-Infrastruktur des Anbieters. Ollama Cloud erhält deine Tutor-Frage, den begrenzten Gesprächsverlauf und den beschriebenen Lernkontext zur Beantwortung.",
  retention:
    "Frage- und Antworttexte werden nicht als operative Log-Inhalte gespeichert. Die technischen Tutor- und Relay-Logs sind auf eine Aufbewahrung von 30 Tagen konfiguriert.",
} satisfies TutorDataCategoryDescription;

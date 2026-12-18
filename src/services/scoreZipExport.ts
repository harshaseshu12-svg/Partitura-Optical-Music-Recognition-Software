/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import JSZip from 'jszip';
import { musicXmlToMidiBytes } from './musicXmlToMidi';

export interface ZipPartEntry {
  staveIndex: number;
  name: string;
  shortName: string;
  musicxml: string;
}

export interface OrchestralZipExportInput {
  title: string;
  composer: string;
  keyLabel: string;
  timeSignature: string;
  fullScore?: {
    filename: string;
    musicxml: string;
  } | null;
  parts: ZipPartEntry[];
}

function sanitizeFileSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 64);
  return cleaned || fallback;
}

export async function downloadOrchestralBundleZip(
  input: OrchestralZipExportInput
): Promise<{ fileCount: number; zipName: string }> {
  const zip = new JSZip();
  const safeTitle = sanitizeFileSegment(input.title, 'Orchestral_Score');
  let fileCount = 0;

  const manifestLines: string[] = [
    `Partitura — Orchestral Score & Parts Bundle`,
    `==========================================`,
    `Title: ${input.title}`,
    `Composer: ${input.composer}`,
    `Concert Key: ${input.keyLabel}`,
    `Time Signature: ${input.timeSignature}`,
    `Included Individual Parts: ${input.parts.length}`,
    ``,
    `Contents:`,
  ];

  // 1. Full Conductor Score (MusicXML + Multi-Track Concert-Pitch MIDI)
  if (input.fullScore?.musicxml) {
    const scoreFolder = zip.folder('00_Full_Score');
    const scoreBase = sanitizeFileSegment(
      input.fullScore.filename.replace(/\.(musicxml|xml)$/i, ''),
      `${safeTitle}_Full_Score`
    );
    scoreFolder?.file(`${scoreBase}.musicxml`, input.fullScore.musicxml);
    manifestLines.push(`  - 00_Full_Score/${scoreBase}.musicxml`);
    fileCount++;

    try {
      const midiBytes = musicXmlToMidiBytes(input.fullScore.musicxml);
      scoreFolder?.file(`${scoreBase}.mid`, midiBytes);
      manifestLines.push(`  - 00_Full_Score/${scoreBase}.mid`);
      fileCount++;
    } catch (err) {
      console.warn('Skipped full-score MIDI in zip:', err);
    }
  }

  // 2. Individual Extracted Parts (MusicXML + MIDI)
  const xmlFolder = zip.folder('01_Individual_Parts_MusicXML');
  const midiFolder = zip.folder('02_Individual_Parts_MIDI');
  const sortedParts = [...input.parts].sort((a, b) => a.staveIndex - b.staveIndex);

  for (let i = 0; i < sortedParts.length; i++) {
    const part = sortedParts[i];
    const numPrefix = String(part.staveIndex || i + 1).padStart(2, '0');
    const safePart = sanitizeFileSegment(part.name || part.shortName, `Part_${numPrefix}`);
    const baseName = `${numPrefix}_${safePart}`;

    xmlFolder?.file(`${baseName}.musicxml`, part.musicxml);
    manifestLines.push(`  - 01_Individual_Parts_MusicXML/${baseName}.musicxml`);
    fileCount++;

    try {
      const midiBytes = musicXmlToMidiBytes(part.musicxml);
      midiFolder?.file(`${baseName}.mid`, midiBytes);
      manifestLines.push(`  - 02_Individual_Parts_MIDI/${baseName}.mid`);
      fileCount++;
    } catch (err) {
      console.warn(`Skipped MIDI for ${part.name} in zip:`, err);
    }
  }

  zip.file('README.txt', manifestLines.join('\n') + '\n');
  fileCount++;

  const zipBlob = await zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  const zipName = `${safeTitle}_Parts_Bundle.zip`;
  const url = URL.createObjectURL(zipBlob);
  const a = document.createElement('a');
  a.href = url;
  a.download = zipName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  return { fileCount, zipName };
}

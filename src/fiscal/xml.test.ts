import { describe, expect, it } from 'vitest';
import { buildCpeXml, lineTax, xmlHash, type CpeXmlData } from './xml.js';

const base: CpeXmlData = {
  docType: '01', series: 'F001', number: 1258, issueDate: '2026-12-15', issueTime: '10:30:00', dueDate: '2027-01-14', currency: 'PEN',
  paymentTerms: 'CREDIT', issuer: { ruc: '20601234567', legalName: 'Comercial Andina S.A.C.', branchCode: '0000' },
  customer: { docType: 'RUC', docNumber: '20512345678', name: 'Distribuidora San Martín S.A.C.', address: 'Jr. Ica 120, Cercado de Lima, Lima' },
  igvPercent: '18.0000', subtotal: '416.10', exempt: '25.00', igv: '70.40', total: '486.50',
  lines: [
    { lineNo: 1, description: 'ACEITE VEGETAL BOTELLA 1 L · Caja x12', unitCode: 'NIU', quantity: '4', unitPrice: '90.0000', amount: '360.00', taxable: true, taxIncluded: true },
    { lineNo: 2, description: 'DETERGENTE 2 KG & <SUAVE>', unitCode: 'NIU', quantity: '6', unitPrice: '17.0000', amount: '101.50', taxable: true, taxIncluded: true },
    { lineNo: 3, description: 'ARROZ EXTRA BOLSA 5 KG', unitCode: 'NIU', quantity: '1', unitPrice: '25.0000', amount: '25.00', taxable: false, taxIncluded: true },
  ],
};

describe('XML del comprobante (UBL 2.1)', () => {
  it('lleva número, tipo, emisor, receptor, forma de pago y totales de la copia fija', () => {
    const xml = buildCpeXml(base);
    expect(xml).toContain('<cbc:ID>F001-00001258</cbc:ID>');
    expect(xml).toContain('<cbc:InvoiceTypeCode listID="0101">01</cbc:InvoiceTypeCode>');
    expect(xml).toContain('<cbc:ID schemeID="6">20601234567</cbc:ID>');
    expect(xml).toContain('<cbc:ID schemeID="6">20512345678</cbc:ID>');
    expect(xml).toContain('<cbc:PaymentMeansID>Credito</cbc:PaymentMeansID>');
    expect(xml).toContain('<cbc:PaymentDueDate>2027-01-14</cbc:PaymentDueDate>');
    expect(xml).toContain('<cbc:PayableAmount currencyID="PEN">486.50</cbc:PayableAmount>');
    expect(xml).toContain('<cbc:LineCountNumeric>3</cbc:LineCountNumeric>');
    // Gravado (391.10) y exonerado (25.00) en subtotales separados.
    expect(xml).toContain('<cbc:TaxableAmount currencyID="PEN">391.10</cbc:TaxableAmount><cbc:TaxAmount currencyID="PEN">70.40</cbc:TaxAmount>');
    expect(xml).toContain('<cbc:ID>9997</cbc:ID><cbc:Name>EXO</cbc:Name>');
    // El texto se escapa.
    expect(xml).toContain('DETERGENTE 2 KG &amp; &lt;SUAVE&gt;');
    expect(xml).not.toContain('<SUAVE>');
  });

  it('boleta a «Clientes varios» y al contado', () => {
    const xml = buildCpeXml({
      ...base, docType: '03', series: 'B002', number: 8, dueDate: null, paymentTerms: 'CASH',
      customer: { docType: null, docNumber: null, name: 'Clientes varios', address: null },
    });
    expect(xml).toContain('<cbc:ID>B002-00000008</cbc:ID>');
    expect(xml).toContain('<cbc:ID schemeID="0">-</cbc:ID>');
    expect(xml).toContain('<cbc:PaymentMeansID>Contado</cbc:PaymentMeansID>');
    expect(xml).not.toContain('DueDate');
  });

  it('base e IGV por línea: separa el IGV incluido, lo calcula si no viene, y nada si es exonerado', () => {
    expect(lineTax({ amount: '360.00', taxable: true, taxIncluded: true }, '18')).toEqual({ base: '305.08', tax: '54.92' });
    expect(lineTax({ amount: '100.00', taxable: true, taxIncluded: false }, '18')).toEqual({ base: '100.00', tax: '18.00' });
    expect(lineTax({ amount: '25.00', taxable: false, taxIncluded: true }, '18')).toEqual({ base: '25.00', tax: '0.00' });
  });

  it('la huella cambia si cambia un solo carácter', () => {
    const a = xmlHash(buildCpeXml(base));
    expect(a).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(xmlHash(buildCpeXml(base))).toBe(a);
    expect(xmlHash(buildCpeXml({ ...base, total: '486.51' }))).not.toBe(a);
  });
});

describe('XML de las notas (UBL 2.1)', () => {
  const nc: CpeXmlData = {
    ...base, docType: '07', series: 'FC01', number: 1, subtotal: '152.54', exempt: '0.00', igv: '27.46', total: '180.00',
    reference: { docType: '01', number: 'F001-00001221', reasonCode: '05', support: 'Descuento comercial por volumen' },
    lines: [{ lineNo: 1, description: 'Descuento · ACEITE VEGETAL BOTELLA 1 L · Caja x12', unitCode: 'NIU', quantity: '1', unitPrice: '180.0000', amount: '180.00', taxable: true, taxIncluded: true }],
  };

  it('NC: CreditNote con el motivo oficial, el comprobante que modifica y sin forma de pago', () => {
    const xml = buildCpeXml(nc);
    expect(xml).toContain('<CreditNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2"');
    expect(xml).toContain('<cbc:ID>FC01-00000001</cbc:ID>');
    expect(xml).toContain('<cac:DiscrepancyResponse><cbc:ReferenceID>F001-00001221</cbc:ReferenceID><cbc:ResponseCode>05</cbc:ResponseCode>');
    expect(xml).toContain('<cbc:DocumentTypeCode>01</cbc:DocumentTypeCode>');
    expect(xml).toContain('<cbc:CreditedQuantity unitCode="NIU">1</cbc:CreditedQuantity>');
    expect(xml).toContain('<cbc:TaxAmount currencyID="PEN">27.46</cbc:TaxAmount>');
    expect(xml).not.toContain('InvoiceTypeCode');
    expect(xml).not.toContain('FormaPago');
    expect(xml.endsWith('</CreditNote>')).toBe(true);
  });

  it('ND: DebitNote con RequestedMonetaryTotal; una nota sin referencia no se arma', () => {
    const xml = buildCpeXml({ ...nc, docType: '08', series: 'FD01', reference: { ...nc.reference!, reasonCode: '01', support: 'Intereses por mora' } });
    expect(xml).toContain('<DebitNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:DebitNote-2"');
    expect(xml).toContain('<cac:RequestedMonetaryTotal>');
    expect(xml).toContain('<cbc:DebitedQuantity unitCode="NIU">1</cbc:DebitedQuantity>');
    expect(() => buildCpeXml({ ...nc, reference: null })).toThrow(/no tiene el comprobante/);
  });

  const gre: CpeXmlData = {
    ...base, docType: '09', series: 'T001', number: 15, dueDate: null, paymentTerms: null,
    igvPercent: '0', subtotal: '0.00', exempt: '0.00', igv: '0.00', total: '0.00',
    customer: { docType: 'RUC', docNumber: '20512345678', name: 'Distribuidora San Martín S.A.C.', address: 'Av. Perú 1450, San Martín de Porres, Lima' },
    guide: {
      reasonCode: '01', transportMode: '02', startDate: '2026-12-15', weightKg: '24.5',
      origin: { address: 'Av. Los Próceres 123, Lima', ubigeo: '150101' }, destination: { address: 'Av. Perú 1450, San Martín de Porres, Lima', ubigeo: '150135' },
      carrier: null, vehiclePlate: 'ABC-123', driver: { name: 'Juan Pérez', docNumber: '45678912', license: 'Q45678912' },
    },
    lines: [{ lineNo: 1, description: 'ACEITE VEGETAL BOTELLA 1 L · Caja x12', unitCode: 'NIU', quantity: '4', unitPrice: '0.0000', amount: '0.00', taxable: false, taxIncluded: false }],
  };

  it('GRE remitente: DespatchAdvice con motivo, transporte privado, partida y llegada con ubigeo, y bienes sin importes', () => {
    const xml = buildCpeXml(gre);
    expect(xml).toContain('<DespatchAdvice xmlns="urn:oasis:names:specification:ubl:schema:xsd:DespatchAdvice-2"');
    expect(xml).toContain('<cbc:ID>T001-00000015</cbc:ID>');
    expect(xml).toMatch(/<cbc:DespatchAdviceTypeCode[^>]*>09<\/cbc:DespatchAdviceTypeCode>/);
    expect(xml).toMatch(/<cbc:HandlingCode[^>]*>01<\/cbc:HandlingCode>/);
    expect(xml).toMatch(/<cbc:TransportModeCode[^>]*>02<\/cbc:TransportModeCode>/);
    expect(xml).toContain('<cbc:GrossWeightMeasure unitCode="KGM">24.500</cbc:GrossWeightMeasure>');
    expect(xml).toContain('<cac:DriverPerson><cbc:ID schemeID="1">45678912</cbc:ID><cbc:FirstName>Juan Pérez</cbc:FirstName>');
    expect(xml).toContain('<cac:IdentityDocumentReference><cbc:ID>Q45678912</cbc:ID></cac:IdentityDocumentReference>');
    expect(xml).toContain('<cac:TransportEquipment><cbc:ID>ABC-123</cbc:ID></cac:TransportEquipment>');
    expect(xml).toContain('<cac:DeliveryAddress><cbc:ID schemeAgencyName="PE:INEI" schemeName="Ubigeos">150135</cbc:ID>');
    expect(xml).toContain('<cac:DespatchAddress><cbc:ID schemeAgencyName="PE:INEI" schemeName="Ubigeos">150101</cbc:ID>');
    expect(xml).toContain('<cbc:DeliveredQuantity unitCode="NIU">4</cbc:DeliveredQuantity>');
    expect(xml).not.toContain('PayableAmount');
    expect(xml).not.toContain('FormaPago');
    expect(xml.endsWith('</DespatchAdvice>')).toBe(true);
  });

  it('GRE por agencia: transporte público con el RUC del transportista; sin datos del traslado no se arma', () => {
    const xml = buildCpeXml({
      ...gre, guide: { ...gre.guide!, transportMode: '01', carrier: { name: 'Transportes Andinos S.A.C.', ruc: '20100070970' }, driver: null, vehiclePlate: null },
    });
    expect(xml).toMatch(/<cbc:TransportModeCode[^>]*>01<\/cbc:TransportModeCode>/);
    expect(xml).toContain('<cac:CarrierParty><cac:PartyIdentification><cbc:ID schemeID="6">20100070970</cbc:ID>');
    expect(xml).not.toContain('DriverPerson');
    expect(() => buildCpeXml({ ...gre, guide: null })).toThrow(/datos del traslado/);
  });
});

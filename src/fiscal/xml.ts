import { cpeNumber, round2, splitTaxIncluded, type GuideDataDto, type Money } from '@saragon436/erp-contracts';
import { Decimal } from 'decimal.js';
import { createHash } from 'node:crypto';

/** Lo que el XML necesita del comprobante: es la copia fija guardada al numerar, nunca los datos vivos. */
export interface CpeXmlData {
  docType: '01' | '03' | '07' | '08' | '09';
  /** NC y ND: el comprobante que modifican (catálogo 09 o 10 para el motivo) y el sustento. */
  reference?: { docType: '01' | '03'; number: string; reasonCode: string; support: string } | null;
  series: string;
  number: number;
  issueDate: string;
  issueTime: string;
  dueDate: string | null;
  currency: string;
  /** Null en la guía de remisión. */
  paymentTerms: 'CASH' | 'CREDIT' | null;
  /** Guía de remisión (09): la copia fija del traslado. */
  guide?: GuideDataDto | null;
  issuer: { ruc: string; legalName: string; branchCode: string };
  customer: { docType: string | null; docNumber: string | null; name: string; address: string | null };
  igvPercent: string;
  subtotal: Money;
  exempt: Money;
  igv: Money;
  total: Money;
  lines: Array<{ lineNo: number; description: string; unitCode: string; quantity: string; unitPrice: string; amount: Money; taxable: boolean; taxIncluded: boolean }>;
}

/** Catálogo 06 de SUNAT: tipo de documento de identidad. Sin documento (boleta a «Clientes varios»): 0 y «-». */
const ID_SCHEME: Record<string, string> = { RUC: '6', DNI: '1', CE: '4', PASAPORTE: '7' };

const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** Base e IGV de una línea. Con precio con IGV, se separa; sin IGV, se calcula; exonerada, sin impuesto. */
export function lineTax(l: Pick<CpeXmlData['lines'][number], 'amount' | 'taxable' | 'taxIncluded'>, igvPercent: string): { base: Money; tax: Money } {
  if (!l.taxable) return { base: round2(l.amount), tax: '0.00' };
  const rate = new Decimal(igvPercent).dividedBy(100).toFixed();
  if (l.taxIncluded) return splitTaxIncluded(l.amount, rate);
  return { base: round2(l.amount), tax: round2(new Decimal(l.amount).times(rate).toFixed()) };
}

/** Elemento raíz, de línea y de cantidad de cada tipo de documento UBL. */
const SHAPE = {
  '01': { root: 'Invoice', line: 'InvoiceLine', qty: 'InvoicedQuantity', total: 'LegalMonetaryTotal' },
  '03': { root: 'Invoice', line: 'InvoiceLine', qty: 'InvoicedQuantity', total: 'LegalMonetaryTotal' },
  '07': { root: 'CreditNote', line: 'CreditNoteLine', qty: 'CreditedQuantity', total: 'LegalMonetaryTotal' },
  '08': { root: 'DebitNote', line: 'DebitNoteLine', qty: 'DebitedQuantity', total: 'RequestedMonetaryTotal' },
} as const;

/**
 * UBL 2.1 (factura y boleta, tipo de operación 0101; NC y ND con su motivo y el comprobante que modifican) con lo mínimo que exige SUNAT para la venta interna. La firma va
 * en ext:UBLExtensions: con el simulador queda vacía; la firma real necesita el certificado digital de la empresa,
 * que nunca está en el repositorio (se configura al pasar al envío real).
 */
export function buildCpeXml(d: CpeXmlData): string {
  if (d.docType === '09') return buildDespatchXml(d);
  const cur = esc(d.currency);
  const shape = SHAPE[d.docType];
  const note = d.docType === '07' || d.docType === '08';
  if (note && !d.reference) throw new Error('La nota no tiene el comprobante que modifica');
  const amount = (tag: string, v: Money) => `<cbc:${tag} currencyID="${cur}">${round2(v)}</cbc:${tag}>`;
  const scheme = d.customer.docType ? (ID_SCHEME[d.customer.docType] ?? '0') : '0';
  const taxable = new Decimal(d.subtotal).minus(d.exempt).toFixed(2);
  const lines = d.lines.map((l) => {
    const t = lineTax(l, d.igvPercent);
    const exempt = !l.taxable;
    return [
      `<cac:${shape.line}>`,
      `<cbc:ID>${l.lineNo}</cbc:ID>`,
      `<cbc:${shape.qty} unitCode="${esc(l.unitCode)}">${esc(l.quantity)}</cbc:${shape.qty}>`,
      amount('LineExtensionAmount', t.base),
      '<cac:PricingReference><cac:AlternativeConditionPrice>',
      amount('PriceAmount', new Decimal(l.amount).dividedBy(l.quantity).toDecimalPlaces(4).toFixed()),
      '<cbc:PriceTypeCode>01</cbc:PriceTypeCode></cac:AlternativeConditionPrice></cac:PricingReference>',
      `<cac:TaxTotal>${amount('TaxAmount', t.tax)}<cac:TaxSubtotal>${amount('TaxableAmount', t.base)}${amount('TaxAmount', t.tax)}`,
      `<cac:TaxCategory><cbc:Percent>${exempt ? '0' : esc(d.igvPercent)}</cbc:Percent>`,
      `<cbc:TaxExemptionReasonCode>${exempt ? '20' : '10'}</cbc:TaxExemptionReasonCode>`,
      exempt
        ? '<cac:TaxScheme><cbc:ID>9997</cbc:ID><cbc:Name>EXO</cbc:Name><cbc:TaxTypeCode>VAT</cbc:TaxTypeCode></cac:TaxScheme>'
        : '<cac:TaxScheme><cbc:ID>1000</cbc:ID><cbc:Name>IGV</cbc:Name><cbc:TaxTypeCode>VAT</cbc:TaxTypeCode></cac:TaxScheme>',
      '</cac:TaxCategory></cac:TaxSubtotal></cac:TaxTotal>',
      `<cac:Item><cbc:Description>${esc(l.description)}</cbc:Description></cac:Item>`,
      `<cac:Price>${amount('PriceAmount', new Decimal(t.base).dividedBy(l.quantity).toDecimalPlaces(4).toFixed())}</cac:Price>`,
      `</cac:${shape.line}>`,
    ].join('');
  });
  const subtotals = [
    new Decimal(taxable).gt(0)
      ? `<cac:TaxSubtotal>${amount('TaxableAmount', taxable)}${amount('TaxAmount', d.igv)}<cac:TaxCategory><cac:TaxScheme><cbc:ID>1000</cbc:ID><cbc:Name>IGV</cbc:Name><cbc:TaxTypeCode>VAT</cbc:TaxTypeCode></cac:TaxScheme></cac:TaxCategory></cac:TaxSubtotal>`
      : '',
    new Decimal(d.exempt).gt(0)
      ? `<cac:TaxSubtotal>${amount('TaxableAmount', d.exempt)}${amount('TaxAmount', '0')}<cac:TaxCategory><cac:TaxScheme><cbc:ID>9997</cbc:ID><cbc:Name>EXO</cbc:Name><cbc:TaxTypeCode>VAT</cbc:TaxTypeCode></cac:TaxScheme></cac:TaxCategory></cac:TaxSubtotal>`
      : '',
  ].join('');
  const payment = note ? '' : d.paymentTerms === 'CREDIT'
    ? `<cac:PaymentTerms><cbc:ID>FormaPago</cbc:ID><cbc:PaymentMeansID>Credito</cbc:PaymentMeansID>${amount('Amount', d.total)}</cac:PaymentTerms>`
      + `<cac:PaymentTerms><cbc:ID>FormaPago</cbc:ID><cbc:PaymentMeansID>Cuota001</cbc:PaymentMeansID>${amount('Amount', d.total)}`
      + `${d.dueDate ? `<cbc:PaymentDueDate>${d.dueDate}</cbc:PaymentDueDate>` : ''}</cac:PaymentTerms>`
    : '<cac:PaymentTerms><cbc:ID>FormaPago</cbc:ID><cbc:PaymentMeansID>Contado</cbc:PaymentMeansID></cac:PaymentTerms>';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<${shape.root} xmlns="urn:oasis:names:specification:ubl:schema:xsd:${shape.root}-2"`,
    ' xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"',
    ' xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"',
    ' xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2">',
    '<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent/></ext:UBLExtension></ext:UBLExtensions>',
    '<cbc:UBLVersionID>2.1</cbc:UBLVersionID><cbc:CustomizationID>2.0</cbc:CustomizationID>',
    `<cbc:ID>${esc(cpeNumber(d.series, d.number))}</cbc:ID>`,
    `<cbc:IssueDate>${d.issueDate}</cbc:IssueDate><cbc:IssueTime>${d.issueTime}</cbc:IssueTime>`,
    !note && d.dueDate ? `<cbc:DueDate>${d.dueDate}</cbc:DueDate>` : '',
    note ? '' : `<cbc:InvoiceTypeCode listID="0101">${d.docType}</cbc:InvoiceTypeCode>`,
    `<cbc:DocumentCurrencyCode>${cur}</cbc:DocumentCurrencyCode>`,
    note
      ? `<cac:DiscrepancyResponse><cbc:ReferenceID>${esc(d.reference!.number)}</cbc:ReferenceID><cbc:ResponseCode>${esc(d.reference!.reasonCode)}</cbc:ResponseCode>`
        + `<cbc:Description>${esc(d.reference!.support)}</cbc:Description></cac:DiscrepancyResponse>`
        + `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${esc(d.reference!.number)}</cbc:ID>`
        + `<cbc:DocumentTypeCode>${d.reference!.docType}</cbc:DocumentTypeCode></cac:InvoiceDocumentReference></cac:BillingReference>`
      : '',
    `<cbc:LineCountNumeric>${d.lines.length}</cbc:LineCountNumeric>`,
    '<cac:AccountingSupplierParty><cac:Party>',
    `<cac:PartyIdentification><cbc:ID schemeID="6">${esc(d.issuer.ruc)}</cbc:ID></cac:PartyIdentification>`,
    `<cac:PartyLegalEntity><cbc:RegistrationName>${esc(d.issuer.legalName)}</cbc:RegistrationName>`,
    `<cac:RegistrationAddress><cbc:AddressTypeCode>${esc(d.issuer.branchCode)}</cbc:AddressTypeCode></cac:RegistrationAddress></cac:PartyLegalEntity>`,
    '</cac:Party></cac:AccountingSupplierParty>',
    '<cac:AccountingCustomerParty><cac:Party>',
    `<cac:PartyIdentification><cbc:ID schemeID="${scheme}">${esc(d.customer.docNumber ?? '-')}</cbc:ID></cac:PartyIdentification>`,
    `<cac:PartyLegalEntity><cbc:RegistrationName>${esc(d.customer.name)}</cbc:RegistrationName>`,
    d.customer.address ? `<cac:RegistrationAddress><cac:AddressLine><cbc:Line>${esc(d.customer.address)}</cbc:Line></cac:AddressLine></cac:RegistrationAddress>` : '',
    '</cac:PartyLegalEntity></cac:Party></cac:AccountingCustomerParty>',
    payment,
    `<cac:TaxTotal>${amount('TaxAmount', d.igv)}${subtotals}</cac:TaxTotal>`,
    `<cac:${shape.total}>`,
    amount('LineExtensionAmount', d.subtotal), amount('TaxInclusiveAmount', d.total), amount('PayableAmount', d.total),
    `</cac:${shape.total}>`,
    ...lines,
    `</${shape.root}>`,
  ].join('');
}

/**
 * GRE remitente (DespatchAdvice UBL 2.1, tipo 09): motivo de traslado (catálogo 20), modalidad (catálogo 18: 01 público
 * con el RUC del transportista, 02 privado con vehículo y conductor), peso bruto, punto de partida y de llegada con su
 * ubigeo, y los bienes sin importes.
 */
export function buildDespatchXml(d: CpeXmlData): string {
  const g = d.guide;
  if (!g) throw new Error('La guía no tiene los datos del traslado');
  const scheme = d.customer.docType ? (ID_SCHEME[d.customer.docType] ?? '0') : '0';
  const address = (tag: string, a: { address: string; ubigeo: string | null }) =>
    `<cac:${tag}>${a.ubigeo ? `<cbc:ID schemeAgencyName="PE:INEI" schemeName="Ubigeos">${esc(a.ubigeo)}</cbc:ID>` : ''}`
    + `<cac:AddressLine><cbc:Line>${esc(a.address)}</cbc:Line></cac:AddressLine></cac:${tag}>`;
  const stage = [
    '<cac:ShipmentStage>',
    `<cbc:TransportModeCode listAgencyName="PE:SUNAT" listName="Modalidad de traslado" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo18">${g.transportMode}</cbc:TransportModeCode>`,
    `<cac:TransitPeriod><cbc:StartDate>${esc(g.startDate)}</cbc:StartDate></cac:TransitPeriod>`,
    g.carrier
      ? `<cac:CarrierParty><cac:PartyIdentification><cbc:ID schemeID="6">${esc(g.carrier.ruc)}</cbc:ID></cac:PartyIdentification>`
        + `<cac:PartyLegalEntity><cbc:RegistrationName>${esc(g.carrier.name)}</cbc:RegistrationName></cac:PartyLegalEntity></cac:CarrierParty>`
      : '',
    g.driver
      ? `<cac:DriverPerson><cbc:ID schemeID="${/^\d{8}$/.test(g.driver.docNumber) ? '1' : '4'}">${esc(g.driver.docNumber)}</cbc:ID>`
        + `<cbc:FirstName>${esc(g.driver.name)}</cbc:FirstName><cbc:JobTitle>Principal</cbc:JobTitle>`
        + `<cac:IdentityDocumentReference><cbc:ID>${esc(g.driver.license)}</cbc:ID></cac:IdentityDocumentReference></cac:DriverPerson>`
      : '',
    '</cac:ShipmentStage>',
  ].join('');
  const lines = d.lines.map((l) => [
    '<cac:DespatchLine>',
    `<cbc:ID>${l.lineNo}</cbc:ID>`,
    `<cbc:DeliveredQuantity unitCode="${esc(l.unitCode)}">${esc(l.quantity)}</cbc:DeliveredQuantity>`,
    `<cac:OrderLineReference><cbc:LineID>${l.lineNo}</cbc:LineID></cac:OrderLineReference>`,
    `<cac:Item><cbc:Description>${esc(l.description)}</cbc:Description></cac:Item>`,
    '</cac:DespatchLine>',
  ].join(''));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<DespatchAdvice xmlns="urn:oasis:names:specification:ubl:schema:xsd:DespatchAdvice-2"',
    ' xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"',
    ' xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"',
    ' xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2">',
    '<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent/></ext:UBLExtension></ext:UBLExtensions>',
    '<cbc:UBLVersionID>2.1</cbc:UBLVersionID><cbc:CustomizationID>2.0</cbc:CustomizationID>',
    `<cbc:ID>${esc(cpeNumber(d.series, d.number))}</cbc:ID>`,
    `<cbc:IssueDate>${d.issueDate}</cbc:IssueDate><cbc:IssueTime>${d.issueTime}</cbc:IssueTime>`,
    '<cbc:DespatchAdviceTypeCode listAgencyName="PE:SUNAT" listName="Tipo de Documento" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo01">09</cbc:DespatchAdviceTypeCode>',
    '<cac:DespatchSupplierParty><cac:Party>',
    `<cac:PartyIdentification><cbc:ID schemeID="6">${esc(d.issuer.ruc)}</cbc:ID></cac:PartyIdentification>`,
    `<cac:PartyLegalEntity><cbc:RegistrationName>${esc(d.issuer.legalName)}</cbc:RegistrationName></cac:PartyLegalEntity>`,
    '</cac:Party></cac:DespatchSupplierParty>',
    '<cac:DeliveryCustomerParty><cac:Party>',
    `<cac:PartyIdentification><cbc:ID schemeID="${scheme}">${esc(d.customer.docNumber ?? '-')}</cbc:ID></cac:PartyIdentification>`,
    `<cac:PartyLegalEntity><cbc:RegistrationName>${esc(d.customer.name)}</cbc:RegistrationName></cac:PartyLegalEntity>`,
    '</cac:Party></cac:DeliveryCustomerParty>',
    '<cac:Shipment><cbc:ID>SUNAT_Envio</cbc:ID>',
    `<cbc:HandlingCode listAgencyName="PE:SUNAT" listName="Motivo de traslado" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo20">${esc(g.reasonCode)}</cbc:HandlingCode>`,
    `<cbc:GrossWeightMeasure unitCode="KGM">${esc(new Decimal(g.weightKg).toFixed(3))}</cbc:GrossWeightMeasure>`,
    stage,
    `<cac:Delivery>${address('DeliveryAddress', g.destination)}<cac:Despatch>${address('DespatchAddress', g.origin)}</cac:Despatch></cac:Delivery>`,
    g.vehiclePlate ? `<cac:TransportHandlingUnit><cac:TransportEquipment><cbc:ID>${esc(g.vehiclePlate)}</cbc:ID></cac:TransportEquipment></cac:TransportHandlingUnit>` : '',
    '</cac:Shipment>',
    ...lines,
    '</DespatchAdvice>',
  ].join('');
}

/** Huella del XML (SHA-256 en base64), la que se guarda como evidencia junto al documento. */
export function xmlHash(xml: string): string {
  return createHash('sha256').update(xml, 'utf8').digest('base64');
}

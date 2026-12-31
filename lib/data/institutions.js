// Country → major universities/colleges. Used for optional University/College
// field at registration. Users may also type a free-text institution.
export const INSTITUTIONS_BY_COUNTRY = {
  Kenya: [
    'University of Nairobi', 'Kenyatta University', 'Moi University',
    'Jomo Kenyatta University of Agriculture and Technology (JKUAT)',
    'Egerton University', 'Maseno University', 'Technical University of Kenya',
    'Strathmore University', 'United States International University (USIU)',
    'Mount Kenya University', 'Catholic University of Eastern Africa',
    'Kenya Methodist University', 'Daystar University', 'Multimedia University of Kenya',
    'Technical University of Mombasa', 'Masinde Muliro University of Science and Technology',
    'Other / Not listed',
  ],
  Uganda: [
    'Makerere University', 'Kyambogo University', 'Uganda Christian University',
    'Mbarara University of Science and Technology', 'Gulu University',
    'Busitema University', 'Uganda Martyrs University', 'Ndejje University',
    'Kampala International University', 'Islamic University in Uganda',
    'Other / Not listed',
  ],
  Tanzania: [
    'University of Dar es Salaam', 'Sokoine University of Agriculture',
    'Ardhi University', 'Muhimbili University of Health and Allied Sciences',
    'University of Dodoma', 'Open University of Tanzania', 'Mzumbe University',
    'Nelson Mandela African Institution of Science and Technology',
    'Other / Not listed',
  ],
  Rwanda: [
    'University of Rwanda', 'African Leadership University',
    'Kigali Independent University', 'University of Kigali',
    'Other / Not listed',
  ],
  Nigeria: [
    'University of Lagos', 'University of Ibadan', 'Obafemi Awolowo University',
    'Ahmadu Bello University', 'University of Nigeria, Nsukka',
    'Covenant University', 'Lagos State University', 'Federal University of Technology, Akure',
    'Other / Not listed',
  ],
  Ghana: [
    'University of Ghana', 'Kwame Nkrumah University of Science and Technology',
    'University of Cape Coast', 'Ashesi University', 'Ghana Institute of Management and Public Administration',
    'Other / Not listed',
  ],
  'South Africa': [
    'University of Cape Town', 'University of the Witwatersrand', 'Stellenbosch University',
    'University of Pretoria', 'University of Johannesburg', 'Rhodes University',
    'Other / Not listed',
  ],
  Uganda: [
    'Makerere University', 'Kyambogo University', 'Uganda Christian University',
    'Mbarara University of Science and Technology', 'Gulu University',
    'Other / Not listed',
  ],
  Venezuela: [
    'Universidad Central de Venezuela', 'Universidad Simón Bolívar',
    'Universidad de Los Andes', 'Universidad Católica Andrés Bello',
    'Universidad de Carabobo', 'Other / Not listed',
  ],
  'United States': [
    'Harvard University', 'Stanford University', 'MIT', 'University of California, Berkeley',
    'Yale University', 'Columbia University', 'Other / Not listed',
  ],
  'United Kingdom': [
    'University of Oxford', 'University of Cambridge', 'Imperial College London',
    'University College London', 'University of Edinburgh', 'Other / Not listed',
  ],
  India: [
    'Indian Institute of Technology (IIT)', 'University of Delhi', 'Jawaharlal Nehru University',
    'Banaras Hindu University', 'Other / Not listed',
  ],
  Ethiopia: [
    'Addis Ababa University', 'Jimma University', 'Bahir Dar University',
    'Hawassa University', 'Other / Not listed',
  ],
  Zambia: [
    'University of Zambia', 'Copperbelt University', 'Mulungushi University',
    'Other / Not listed',
  ],
  Zimbabwe: [
    'University of Zimbabwe', 'National University of Science and Technology',
    'Midlands State University', 'Other / Not listed',
  ],
  Egypt: [
    'Cairo University', 'American University in Cairo', 'Alexandria University',
    'Ain Shams University', 'Other / Not listed',
  ],
  Canada: [
    'University of Toronto', 'McGill University', 'University of British Columbia',
    'University of Waterloo', 'Other / Not listed',
  ],
  Australia: [
    'University of Melbourne', 'Australian National University', 'University of Sydney',
    'University of Queensland', 'Other / Not listed',
  ],
  Germany: [
    'Technical University of Munich', 'Ludwig Maximilian University of Munich',
    'Heidelberg University', 'Other / Not listed',
  ],
  UAE: [
    'United Arab Emirates University', 'American University of Sharjah',
    'Khalifa University', 'Other / Not listed',
  ],
};

export function getInstitutionsForCountry(country) {
  if (!country) return [];
  return INSTITUTIONS_BY_COUNTRY[country] || ['Other / Not listed'];
}

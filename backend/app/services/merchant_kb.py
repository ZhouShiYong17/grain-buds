"""Built-in Singapore merchant & transaction-type knowledge (deterministic heuristics).

Each merchant rule: (regex, merchant display name, category key, confidence, direction)
direction: 'out' | 'in' | None (any). Order matters: first match wins, so specific
patterns (GrabFood) precede general ones (Grab).
"""
from __future__ import annotations

import re

_M = [
    # --- Grab family: different products, different meaning
    (r"\bGRAB\s*\*?\s*FOOD|\bGRABFOOD", "GrabFood", "food.food_delivery", 0.95, "out"),
    (r"\bGRAB\s*\*?\s*MART|\bGRABMART", "GrabMart", "groceries.supermarkets", 0.9, "out"),
    (r"\bGRAB\s*\*?\s*(PAY\s*)?TOP\s*-?UP|\bGRABPAY\s*(TOP|WALLET)", "GrabPay top-up", "other.misc", 0.55, "out"),
    (r"\bGRAB\s*\*?\s*(RIDES?|TRANSPORT|CAR|TAXI|HITCH)|\bGRAB\s*\*\s*A-|\bGRAB\s+A-", "Grab rides", "transport.ride_hailing", 0.9, "out"),
    (r"\bGRAB\s*\*?\s*EXPRESS", "GrabExpress", "other.misc", 0.7, "out"),
    (r"\bGRAB\b|\bGRABPAY\b", "Grab", "transport.ride_hailing", 0.55, "out"),
    (r"\bGOJEK\b", "Gojek", "transport.ride_hailing", 0.85, "out"),
    (r"\bTADA\b", "TADA", "transport.ride_hailing", 0.85, "out"),
    (r"\bRYDE\b", "Ryde", "transport.ride_hailing", 0.85, "out"),
    (r"COMFORT\s*DELGRO|\bCDG\s*(TAXI|ZIG)|\bZIG\b", "ComfortDelGro", "transport.taxi", 0.85, "out"),
    (r"FOODPANDA|FOOD\s*PANDA", "foodpanda", "food.food_delivery", 0.95, "out"),
    (r"DELIVEROO", "Deliveroo", "food.food_delivery", 0.95, "out"),
    (r"SIMPLYGO|SIMPLY\s*GO|BUS\s*/\s*MRT|TRANSIT\s*LINK|EZ-?LINK", "SimplyGo", "transport.mrt", 0.92, "out"),
    (r"\bSMRT\b", "SMRT", "transport.mrt", 0.85, "out"),
    (r"\bSBS\s*TRANSIT", "SBS Transit", "transport.bus", 0.85, "out"),
    # --- groceries
    (r"NTUC\s*FAIRPRICE|FAIRPRICE|\bFP\s*XTRA|FINEST\s*FAIRPRICE|\bNTUC\s*FP\b", "FairPrice", "groceries.supermarkets", 0.95, "out"),
    (r"SHENG\s*SIONG", "Sheng Siong", "groceries.supermarkets", 0.95, "out"),
    (r"COLD\s*STORAGE|CS\s*FRESH", "Cold Storage", "groceries.supermarkets", 0.95, "out"),
    (r"\bGIANT\b", "Giant", "groceries.supermarkets", 0.9, "out"),
    (r"DON\s*DON\s*DONKI|DONKI|DON\s*QUIJOTE", "Don Don Donki", "groceries.supermarkets", 0.85, "out"),
    (r"LAWSON|FAMILY\s*MART|7\s*-?\s*ELEVEN|\bCHEERS\b", "Convenience store", "food.snacks", 0.75, "out"),
    (r"REDMART", "RedMart", "groceries.supermarkets", 0.9, "out"),
    (r"\bPRIME\s*SUPERMARKET", "Prime Supermarket", "groceries.supermarkets", 0.9, "out"),
    (r"\bWET\s*MARKET|\bMARKET\s*STALL", "Wet market", "groceries.fresh_food", 0.75, "out"),
    # --- food & drinks
    (r"MCDONALD", "McDonald's", "food.restaurants", 0.9, "out"),
    (r"\bKFC\b", "KFC", "food.restaurants", 0.9, "out"),
    (r"BURGER\s*KING", "Burger King", "food.restaurants", 0.9, "out"),
    (r"\bSUBWAY\b", "Subway", "food.restaurants", 0.85, "out"),
    (r"JOLLIBEE", "Jollibee", "food.restaurants", 0.9, "out"),
    (r"DIN\s*TAI\s*FUNG", "Din Tai Fung", "food.restaurants", 0.9, "out"),
    (r"HAIDILAO|HAI\s*DI\s*LAO", "Haidilao", "food.restaurants", 0.9, "out"),
    (r"STARBUCKS", "Starbucks", "food.coffee", 0.95, "out"),
    (r"COFFEE\s*BEAN", "The Coffee Bean", "food.coffee", 0.9, "out"),
    (r"FLASH\s*COFFEE", "Flash Coffee", "food.coffee", 0.9, "out"),
    (r"YA\s*KUN", "Ya Kun Kaya Toast", "food.cafes", 0.9, "out"),
    (r"TOAST\s*BOX", "Toast Box", "food.cafes", 0.9, "out"),
    (r"\bLUCKIN\b", "Luckin Coffee", "food.coffee", 0.9, "out"),
    (r"\bPRET\b", "Pret A Manger", "food.cafes", 0.85, "out"),
    (r"KOPITIAM", "Kopitiam", "food.food_court", 0.9, "out"),
    (r"FOOD\s*REPUBLIC", "Food Republic", "food.food_court", 0.9, "out"),
    (r"\bKOUFU\b", "Koufu", "food.food_court", 0.9, "out"),
    (r"FOOD\s*JUNCTION", "Food Junction", "food.food_court", 0.9, "out"),
    (r"HAWKER|FOOD\s*(CENT(RE|ER)|CTR)\b|MARKET\s*&\s*FOOD", "Hawker centre", "food.hawker", 0.8, "out"),
    (r"\bLIHO\b|\bKOI\s*(THE|CAFE)?\b|GONG\s*CHA|CHAGEE|MIXUE|\bPLAYMADE\b|\bHEYTEA\b|\bCHICHA\b", "Bubble tea", "food.drinks", 0.85, "out"),
    (r"\b7-?ELEVEN\b|\bCHEERS\b", "Convenience store", "food.snacks", 0.75, "out"),
    # --- shopping
    (r"SHOPEE", "Shopee", "shopping.online_shopping", 0.9, "out"),
    (r"LAZADA", "Lazada", "shopping.online_shopping", 0.9, "out"),
    (r"AMAZON|AMZN", "Amazon", "shopping.online_shopping", 0.85, "out"),
    (r"TAOBAO|淘宝", "Taobao", "shopping.online_shopping", 0.9, "out"),
    (r"QOO10", "Qoo10", "shopping.online_shopping", 0.9, "out"),
    (r"\bTEMU\b", "Temu", "shopping.online_shopping", 0.9, "out"),
    (r"UNIQLO", "Uniqlo", "shopping.clothing", 0.9, "out"),
    (r"\bH\s*&\s*M\b|\bH\s*AND\s*M\b", "H&M", "shopping.clothing", 0.85, "out"),
    (r"\bZARA\b", "Zara", "shopping.clothing", 0.9, "out"),
    (r"COURTS", "Courts", "shopping.electronics", 0.85, "out"),
    (r"CHALLENGER", "Challenger", "shopping.electronics", 0.9, "out"),
    (r"HARVEY\s*NORMAN", "Harvey Norman", "shopping.electronics", 0.85, "out"),
    (r"BEST\s*DENKI", "Best Denki", "shopping.electronics", 0.9, "out"),
    (r"APPLE\s*STORE|APPLE\s*ORCHARD", "Apple Store", "shopping.electronics", 0.85, "out"),
    (r"\bIKEA\b", "IKEA", "housing.furniture", 0.85, "out"),
    (r"\bDAISO\b", "Daiso", "shopping.household_products", 0.85, "out"),
    (r"WATSONS", "Watsons", "shopping.personal_care", 0.85, "out"),
    (r"\bGUARDIAN\b", "Guardian", "healthcare.pharmacy", 0.8, "out"),
    (r"\bUNITY\s*PHARMACY", "Unity", "healthcare.pharmacy", 0.85, "out"),
    (r"SEPHORA", "Sephora", "shopping.personal_care", 0.85, "out"),
    # --- utilities
    (r"SP\s*SERVICES|SP\s*GROUP|\bSPGROUP\b", "SP Group", "utilities.electricity", 0.9, "out"),
    (r"GENECO|KEPPEL\s*ELECTRIC|SEMBCORP\s*POWER|TUAS\s*POWER|SENOKO", "Electricity retailer", "utilities.electricity", 0.85, "out"),
    (r"CITY\s*ENERGY|CITY\s*GAS", "City Energy", "utilities.other_utilities", 0.85, "out"),
    (r"\bPUB\b", "PUB", "utilities.water", 0.75, "out"),
    (r"SINGTEL", "Singtel", "utilities.mobile", 0.85, "out"),
    (r"STARHUB", "StarHub", "utilities.mobile", 0.85, "out"),
    (r"\bM1\b|\bM1\s*LIMITED", "M1", "utilities.mobile", 0.8, "out"),
    (r"CIRCLES\.?\s*LIFE", "Circles.Life", "utilities.mobile", 0.9, "out"),
    (r"\bGIGA\b|\bSIMBA\b|\bGOMO\b|\bHEYA\b", "Mobile plan", "utilities.mobile", 0.8, "out"),
    (r"MYREPUBLIC|VIEWQWEST|WHIZCOMMS", "Broadband", "utilities.internet", 0.85, "out"),
    # --- subscriptions
    (r"NETFLIX", "Netflix", "subscriptions.streaming", 0.95, "out"),
    (r"SPOTIFY", "Spotify", "subscriptions.streaming", 0.95, "out"),
    (r"DISNEY\s*\+|DISNEYPLUS|DISNEY\s*PLUS", "Disney+", "subscriptions.streaming", 0.95, "out"),
    (r"YOUTUBE\s*(PREMIUM|MUSIC)|GOOGLE\s*\*?\s*YOUTUBE", "YouTube Premium", "subscriptions.streaming", 0.9, "out"),
    (r"OPENAI|CHATGPT", "OpenAI", "subscriptions.ai_subscriptions", 0.95, "out"),
    (r"ANTHROPIC|CLAUDE\.AI", "Anthropic", "subscriptions.ai_subscriptions", 0.95, "out"),
    (r"MIDJOURNEY|PERPLEXITY|CURSOR\s*(AI|\.SH)?", "AI service", "subscriptions.ai_subscriptions", 0.85, "out"),
    (r"GITHUB", "GitHub", "subscriptions.software", 0.9, "out"),
    (r"MICROSOFT|MSFT\s*\*|OFFICE\s*365", "Microsoft", "subscriptions.software", 0.8, "out"),
    (r"ADOBE", "Adobe", "subscriptions.software", 0.9, "out"),
    (r"GOOGLE\s*\*?\s*(ONE|STORAGE|CLOUD)", "Google One", "subscriptions.cloud_services", 0.9, "out"),
    (r"DROPBOX", "Dropbox", "subscriptions.cloud_services", 0.9, "out"),
    (r"APPLE\.COM\s*/?\s*BILL|ITUNES|ICLOUD", "Apple services", "subscriptions.cloud_services", 0.7, "out"),
    (r"\bAWS\b|AMAZON\s*WEB\s*SERVICES", "AWS", "subscriptions.cloud_services", 0.9, "out"),
    # --- travel
    (r"SINGAPORE\s*AIRLINES|\bSIA\b|SINGAPOREAIR", "Singapore Airlines", "travel.flights", 0.9, "out"),
    (r"\bSCOOT\b", "Scoot", "travel.flights", 0.9, "out"),
    (r"JETSTAR", "Jetstar", "travel.flights", 0.9, "out"),
    (r"AIRASIA", "AirAsia", "travel.flights", 0.9, "out"),
    (r"CATHAY\s*PACIFIC", "Cathay Pacific", "travel.flights", 0.9, "out"),
    (r"EMIRATES", "Emirates", "travel.flights", 0.85, "out"),
    (r"\bJAL\b|JAPAN\s*AIRLINES|\bANA\b|ALL\s*NIPPON", "Japanese airline", "travel.flights", 0.85, "out"),
    (r"AGODA", "Agoda", "travel.hotels", 0.9, "out"),
    (r"BOOKING\.COM|BOOKING\s*COM", "Booking.com", "travel.hotels", 0.9, "out"),
    (r"EXPEDIA", "Expedia", "travel.hotels", 0.85, "out"),
    (r"AIRBNB", "Airbnb", "travel.hotels", 0.9, "out"),
    (r"TRIP\.COM|CTRIP", "Trip.com", "travel.flights", 0.8, "out"),
    (r"\bKLOOK\b", "Klook", "travel.attractions", 0.85, "out"),
    (r"\bHOTEL\b|\bRESORT\b|\bINN\b|\bRYOKAN\b|\bSTAY\b|HOSTEL|AIRBNB|AGODA|BOOKING\.COM", "Hotel", "travel.hotels", 0.7, "out"),
    (r"\bJR\s*(EAST|WEST|CENTRAL)|SUICA|PASMO|ICOCA", "Japan transit", "travel.overseas_transport", 0.85, "out"),
    # --- entertainment
    (r"GOLDEN\s*VILLAGE|\bGV\s|SHAW\s*THEATRES|CATHAY\s*CINEPLEX", "Cinema", "entertainment.movies", 0.9, "out"),
    (r"STEAM\s*(GAMES|POWERED)?|STEAMGAMES|PLAYSTATION|NINTENDO|XBOX", "Gaming", "entertainment.gaming", 0.9, "out"),
    (r"SISTIC|TICKETMASTER|TICKETEK", "Ticketing", "entertainment.events", 0.85, "out"),
    (r"KINOKUNIYA|POPULAR\s*BOOK|TIMES\s*BOOKSTORE", "Bookstore", "entertainment.books", 0.85, "out"),
    # --- healthcare & fitness
    (r"RAFFLES\s*MEDICAL|POLYCLINIC|\bCLINIC\b|MEDICAL\s*CENT|\bHOSPITAL\b|\bPARKWAY\b|\bMT\s*ELIZABETH", "Medical", "healthcare.medical", 0.85, "out"),
    (r"\bDENTAL\b|DENTIST", "Dental", "healthcare.dental", 0.9, "out"),
    (r"ANYTIME\s*FITNESS|FITNESS\s*FIRST|CLASSPASS|ACTIVE\s*SG|ACTIVESG|PURE\s*FITNESS|\bGYM\b", "Fitness", "healthcare.fitness", 0.85, "out"),
    # --- pets
    (r"PET\s*LOVERS|PETS\s*AVENUE|PERROMART|PET\s*SHOP|PETSHOP|\bPETS?\s*MART", "Pet store", "pets.pet_supplies", 0.85, "out"),
    (r"\bVET\b|VETERINARY|ANIMAL\s*(CLINIC|HOSPITAL)", "Veterinary", "pets.vet", 0.85, "out"),
    (r"PET\s*GROOM", "Pet grooming", "pets.grooming", 0.85, "out"),
    # --- insurance
    (r"PRUDENTIAL|GREAT\s*EASTERN|\bAIA\b|NTUC\s*INCOME|INCOME\s*INSURANCE|AVIVA|SINGLIFE|MANULIFE|\bFWD\b|TOKIO\s*MARINE|HSBC\s*LIFE", "Insurance", "insurance.life_insurance", 0.85, "out"),
    # --- education
    (r"UDEMY|COURSERA|SKILLSFUTURE|EDX|LINKEDIN\s*LEARNING", "Online learning", "education.courses", 0.85, "out"),
    # --- transport (vehicle)
    (r"\bSHELL\b|\bESSO\b|CALTEX|\bSPC\b|SINOPEC", "Petrol station", "transport.petrol", 0.85, "out"),
    (r"CARPARK|CAR\s*PARK|PARKING|PARKING\.SG|\bURA\b", "Parking", "transport.parking", 0.8, "out"),
    (r"\bERP\b|AUTOPASS", "ERP / tolls", "transport.tolls", 0.85, "out"),
    # --- government & taxes
    (r"\bIRAS\b", "IRAS", "taxes_fees.income_tax", 0.9, "out"),
    (r"\bICA\b|\bLTA\b|\bMOM\b|GOV\.SG|\bHDB\b\s*(FEE|PARKING)", "Government", "taxes_fees.government_charges", 0.75, "out"),
]

MERCHANT_RULES = [(re.compile(p, re.IGNORECASE), name, cat, conf, d) for p, name, cat, conf, d in _M]

# Transaction-type heuristics: (regex, txn_type, category key, purpose, confidence, direction, account types or None)
_T = [
    (r"FOREIGN\s*(CURRENCY|CCY)\s*(TRANSACTION|TXN)?\s*FEE|FCY\s*(TXN|TRANSACTION)?\s*FEE|CCY\s*CONVERSION\s*FEE|ADMIN\s*FEE\s*-?\s*FOREIGN",
     "fee", "taxes_fees.fx_fees", None, 0.9, "out", None),
    (r"FINANCE\s*CHARGE|INTEREST\s*CHARGE|LATE\s*(PAYMENT\s*)?(CHARGE|FEE)|ANNUAL\s*FEE|SERVICE\s*(CHARGE|FEE)|FALL\s*BELOW\s*FEE|CARD\s*FEE|COMMISSION",
     "fee", "taxes_fees.banking_fees", None, 0.85, "out", None),
    (r"BONUS\s*INTEREST|INTEREST\s*(CREDIT|EARNED|PAID)|\bINT\s*CR|CREDIT\s*INTEREST|^INTEREST\b",
     "income_interest", "income.interest", None, 0.95, "in", None),
    (r"\bDIVIDEND|\bDIV\s", "income_dividend", "income.dividends", None, 0.9, "in", None),
    (r"\bSALARY\b|ICT\s*SALARY|\bSALARY\s*\d{6}|\bPAYROLL\b|\bSAL\s|SALA\b|GIRO\s*-?\s*SALARY|\bPAYSLIP", "income_salary", "income.salary", None, 0.92, "in", None),
    (r"\bBONUS\b|\bAWS\b|ANNUAL\s*WAGE\s*SUPPLEMENT|13TH\s*MONTH", "income_bonus", "income.bonus", None, 0.85, "in", None),
    (r"CASHBACK|CASH\s*BACK|REBATE", "income_other", "income.refunds_rebates", None, 0.8, "in", None),
    # credit-card side: payments received
    (r"PAYMENT\s*-?\s*THANK\s*YOU|PAYMENT\s*RECEIVED|PAYMT\s*THANK|THANK\s*YOU\s*FOR\s*(YOUR\s*)?PAYMENT|PAYMENT\s*-\s*DBS|FAST\s*INCOMING\s*PAYMENT|^PAYMENT\b",
     "cc_payment", "transfers.card_repayment", None, 0.92, "in", ("credit_card",)),
    # bank side: paying a card
    (r"(CREDIT\s*)?CARD\s*(PAYMENT|PYMT|BILL)|BILL\s*PAYMENT.*(CARD|VISA|MASTERCARD|AMEX)|(DBS|POSB|OCBC|UOB|CITI|HSBC|SCB)\s*(CREDIT\s*)?CARDS?\b|TO\s*(CREDIT\s*)?CARD\s*\d|PAYMENT\s*TO\s*(CREDIT\s*)?CARD",
     "cc_payment", "transfers.card_repayment", None, 0.85, "out", None),
    (r"\bREFUND\b|\bREVERSAL\b|\bRETURN(ED)?\b|\bCHARGEBACK\b|\bCREDIT\s*ADJ", "refund", None, None, 0.8, "in", None),
    (r"\bATM\b.*(WITHDRAW|CASH)|CASH\s*WITHDRAWAL|ATM\s*WDL|\bNETS\s*ATM|\bAWL\b", "cash_withdrawal", "transfers.cash_withdrawal", None, 0.92, "out", None),
    (r"CASH\s*DEPOSIT|\bCDM\b|DEPOSIT\s*MACHINE", "cash_deposit", "transfers.cash_deposit", None, 0.9, "in", None),
    (r"\bUTCA(?:UTCA)?[- ]|\bUNIT\s*TRUST\s*(?:SUBSCRIPTION|PURCHASE)|\bFUND\s*SUBSCRIPTION",
     "investment_buy", "investments.investment_buy", None, 0.92, "out", None),
    (r"\b(?:UNIT\s*TRUST|FUND)\s*REDEMPTION", "investment_sell", "investments.investment_sell", None, 0.9, "in", None),
    (r"ENDOWUS|\bSYFE\b|STASHAWAY|TIGER\s*BROKERS|TIGER\s*FINTECH|\bMOOMOO\b|\bFUTU\b|INTERACTIVE\s*BROKERS|\bIBKR\b|\bPOEMS\b|PHILLIP\s*SEC|\bSAXO\b|\bCDP\b|\bSRS\s*(CONTRIBUTION|ACCOUNT)|\bFSMONE\b|\bWEBULL\b",
     "investment_buy", "investments.investment_buy", None, 0.8, "out", None),
    (r"ENDOWUS|\bSYFE\b|STASHAWAY|TIGER\s*BROKERS|\bMOOMOO\b|\bFUTU\b|INTERACTIVE\s*BROKERS|\bIBKR\b|\bPOEMS\b|\bSAXO\b|\bCDP\b|\bWEBULL\b",
     "investment_sell", "investments.investment_sell", None, 0.6, "in", None),
    (r"HOME\s*LOAN|MORTGAGE|HDB\s*LOAN|LOAN\s*(REPAYMENT|INSTALMENT|INSTALLMENT)|CAR\s*LOAN|\bRENOVATION\s*LOAN", "loan_repayment", "transfers.loan_principal", None, 0.75, "out", None),
    (r"LOAN\s*(DISBURSEMENT|PROCEEDS|DRAWDOWN)", "loan_proceeds", "transfers.loan_proceeds", None, 0.8, "in", None),
    (r"\bFX\b|FOREIGN\s*EXCHANGE|CURRENCY\s*(EXCHANGE|CONVERSION)|MULTI-?CURRENCY", "fx_exchange", "transfers.fx_exchange", None, 0.7, None, None),
    (r"\bRENT(AL)?\b", "expense", "housing.rental", None, 0.7, "out", None),
    # personal transfers: purpose unknown unless learned
    (r"PAYNOW|PAY\s*NOW|\bFAST\b|FUNDS?\s*TRANSFER|\bIBG\b|\bGIRO\b|TRANSFER|\bTRF\b|\bTFR\b|I-?BANK|INTERBANK|\bMEPS\b|\bTT\b\s|TELEGRAPHIC",
     "transfer_external", None, "unknown", 0.5, None, None),
]

TYPE_RULES = [(re.compile(p, re.IGNORECASE), t, c, pur, conf, d, acc) for p, t, c, pur, conf, d, acc in _T]

PROMPT_INJECTION_PATTERNS = re.compile(
    r"ignore\s+(all\s+)?(previous|prior|above)\s+instructions|system\s*prompt|you\s+are\s+now|"
    r"disregard\s+(the\s+)?(rules|instructions)|execute\s+(the\s+)?(command|tool|shell)|"
    r"run\s+(this\s+)?(command|script)|rm\s+-rf|powershell|curl\s+http|<\s*/?\s*(system|assistant|tool)\s*>|"
    r"忽略(之前|以上|所有)的?(指令|指示)|系统提示",
    re.IGNORECASE,
)

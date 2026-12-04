//+------------------------------------------------------------------+
//|                                             XAUUSD_Scalper.mq5   |
//|                              Scalping EA for Exness 3-digit XAUUSD|
//|                                                        200-240pt |
//+------------------------------------------------------------------+
#property copyright "Kilo"
#property link      ""
#property version   "1.00"
#property strict

//--- Standard library
#include <Trade\Trade.mqh>
#include <Trade\PositionInfo.mqh>

//====================================================================
// INPUT PARAMETERS
//====================================================================
input group "=== Risk Management ==="
input double   InpRiskPercent    = 1.0;   // Risk per trade (% of balance); 0 = use fixed lot
input double   InpFixedLot       = 0.01;  // Fixed lot size (used when RiskPercent = 0)
input int      InpMaxSpread      = 240;   // Max spread in points (200-240 typical for XAUUSD)
input int      InpSlippage       = 10;    // Max slippage in points
input ulong    InpMagicNumber    = 123456;// Magic number (order ID tag)

input group "=== Strategy ==="
input int      InpFastEMA        = 20;    // Fast EMA period
input int      InpSlowEMA        = 50;    // Slow EMA period
input int      InpRSIPeriod      = 14;    // RSI period
input int      InpRSIOverbought  = 70;    // RSI overbought level
input int      InpRSIOversold    = 30;    // RSI oversold level
input ENUM_TIMEFRAMES InpTF      = PERIOD_M5; // Signal timeframe

input group "=== Exit ==="
input int      InpStopLoss       = 300;   // Stop Loss in points
input int      InpTakeProfit     = 600;   // Take Profit in points
input int      InpTrailingStop   = 150;   // Trailing Stop in points (0 = off)
input int      InpTrailingStep   = 50;    // Trailing Step in points
input int      InpBreakEven      = 200;   // BreakEven trigger in points (0 = off)
input int      InpBreakEvenPlus  = 20;    // BreakEven offset in points

input group "=== Time Filter (server time) ==="
input bool     InpUseTimeFilter  = false; // Enable trading hours filter
input int      InpTradeStartHour = 0;     // Allowed trading start hour
input int      InpTradeEndHour   = 23;    // Allowed trading end hour

//====================================================================
// GLOBALS
//====================================================================
CTrade            trade;
CPositionInfo     posInfo;

int               hFastEMA;
int               hSlowEMA;
int               hRSI;

datetime          gLastBar   = 0;   // Last processed bar time
bool              gInitialized = false;

//+------------------------------------------------------------------+
//| Expert initialization                                            |
//+------------------------------------------------------------------+
int OnInit()
{
   //--- Trade setup
   trade.SetExpertMagicNumber(InpMagicNumber);
   trade.SetDeviationInPoints(InpSlippage);
   // Exness typically supports Immediate or Cancel (IOC) filling
   trade.SetTypeFilling(ORDER_FILLING_IOC);
   trade.SetAsyncMode(false);

   posInfo.Select(_Symbol);

   //--- Indicator handles
   hFastEMA = iMA(_Symbol, InpTF, InpFastEMA, 0, MODE_EMA, PRICE_CLOSE);
   hSlowEMA = iMA(_Symbol, InpTF, InpSlowEMA, 0, MODE_EMA, PRICE_CLOSE);
   hRSI     = iRSI(_Symbol, InpTF, InpRSIPeriod, PRICE_CLOSE);

   if(hFastEMA == INVALID_HANDLE || hSlowEMA == INVALID_HANDLE || hRSI == INVALID_HANDLE)
   {
      Print("XAUUSD_Scalper: Failed to create indicator handles");
      return(INIT_FAILED);
   }

   gInitialized = true;
   Print("XAUUSD_Scalper initialized | Symbol: ", _Symbol, " | Digits: ", _Digits,
         " | Point: ", _Point, " | Magic: ", InpMagicNumber);
   return(INIT_SUCCEEDED);
}

//+------------------------------------------------------------------+
//| Expert deinitialization                                          |
//+------------------------------------------------------------------+
void OnDeinit(const int reason)
{
   IndicatorRelease(hFastEMA);
   IndicatorRelease(hSlowEMA);
   IndicatorRelease(hRSI);
   gInitialized = false;
}

//+------------------------------------------------------------------+
//| Expert tick                                                      |
//+------------------------------------------------------------------+
void OnTick()
{
   if(!gInitialized) return;

   //--- Session / time filter
   if(!IsTradeTimeAllowed()) return;

   //--- Spread filter (protects scalping entries from wide spreads)
   long spread = SymbolInfoInteger(_Symbol, SYMBOL_SPREAD);
   if(spread > InpMaxSpread) return;

   //--- Manage open positions (trailing stop, breakeven)
   ManagePositions();

   //--- New-bar signal detection only (avoid repeated entries per tick)
   datetime barTime = iTime(_Symbol, InpTF, 0);
   if(barTime == gLastBar) return;
   gLastBar = barTime;

   //--- One position per symbol at a time
   if(CountPositions(InpMagicNumber) > 0) return;

   //--- Wait until indicators are fully calculated
   int barsNeeded = MathMax(InpSlowEMA, InpRSIPeriod) + 5;
   if(Bars(_Symbol, InpTF) < barsNeeded) return;

   //--- Copy indicator buffers
   double fastEMA[], slowEMA[], rsi[];
   ArraySetAsSeries(fastEMA, true);
   ArraySetAsSeries(slowEMA, true);
   ArraySetAsSeries(rsi, true);

   if(CopyBuffer(hFastEMA, 0, 0, 3, fastEMA) < 3) return;
   if(CopyBuffer(hSlowEMA, 0, 0, 3, slowEMA) < 3) return;
   if(CopyBuffer(hRSI,     0, 0, 3, rsi)     < 3) return;

   //--- Signal logic: EMA cross + RSI filter
   bool buyCross  = (fastEMA[1] <= slowEMA[1]) && (fastEMA[0] > slowEMA[0]);
   bool sellCross = (fastEMA[1] >= slowEMA[1]) && (fastEMA[0] < slowEMA[0]);

   bool buyOk  = buyCross  && (rsi[0] < (double)InpRSIOverbought);
   bool sellOk = sellCross && (rsi[0] > (double)InpRSIOversold);

   if(!buyOk && !sellOk) return;

   //--- Calculate lot size
   double lot = CalculateLot();
   if(lot <= 0) return;

   //--- Normalize lot to symbol volume step
   lot = NormalizeLot(lot);

   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double slDist = InpStopLoss * _Point;
   double tpDist = InpTakeProfit * _Point;

   if(buyOk)
   {
      double sl = NormalizePrice(ask - slDist);
      double tp = NormalizePrice(ask + tpDist);
      Print("XAUUSD_Scalper: BUY signal | lot=", lot, " ask=", ask, " sl=", sl, " tp=", tp);
      trade.Buy(lot, _Symbol, ask, sl, tp, "XAUUSD Scalper BUY");
   }
   else if(sellOk)
   {
      double sl = NormalizePrice(bid + slDist);
      double tp = NormalizePrice(bid - tpDist);
      Print("XAUUSD_Scalper: SELL signal | lot=", lot, " bid=", bid, " sl=", sl, " tp=", tp);
      trade.Sell(lot, _Symbol, bid, sl, tp, "XAUUSD Scalper SELL");
   }
}

//+------------------------------------------------------------------+
//| Count positions with given magic number on current symbol        |
//+------------------------------------------------------------------+
int CountPositions(ulong magic)
{
   int count = 0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      if(PositionGetSymbol(i) != _Symbol) continue;
      if(PositionGetInteger(POSITION_MAGIC) != magic) continue;
      count++;
   }
   return count;
}

//+------------------------------------------------------------------+
//| Manage open positions: trailing stop + breakeven                 |
//+------------------------------------------------------------------+
void ManagePositions()
{
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagicNumber) continue;

      ENUM_POSITION_TYPE type = (ENUM_POSITION_TYPE)PositionGetInteger(POSITION_TYPE);
      double openPrice = PositionGetDouble(POSITION_PRICE_OPEN);
      double sl        = PositionGetDouble(POSITION_SL);
      double tp        = PositionGetDouble(POSITION_TP);
      double bid       = SymbolInfoDouble(_Symbol, SYMBOL_BID);
      double ask       = SymbolInfoDouble(_Symbol, SYMBOL_ASK);

      double trailDist   = InpTrailingStop * _Point;
      double trailStep   = InpTrailingStep  * _Point;
      double beTrigger   = InpBreakEven    * _Point;
      double bePlus      = InpBreakEvenPlus* _Point;

      //--- Breakeven
      if(InpBreakEven > 0)
      {
         double newSL = sl;
         if(type == POSITION_TYPE_BUY)
         {
            if(bid - openPrice >= beTrigger)
               newSL = NormalizePrice(openPrice + bePlus);
         }
         else
         {
            if(openPrice - ask >= beTrigger)
               newSL = NormalizePrice(openPrice - bePlus);
         }
         if(newSL != sl && IsSLValid(type, newSL))
         {
            trade.PositionModify(ticket, newSL, tp);
            continue;
         }
      }

      //--- Trailing stop
      if(InpTrailingStop > 0)
      {
         double newSL = sl;
         if(type == POSITION_TYPE_BUY)
         {
            if(bid - openPrice > trailDist)
            {
               newSL = NormalizePrice(bid - trailDist);
               if(newSL > sl + trailStep) trade.PositionModify(ticket, newSL, tp);
            }
         }
         else
         {
            if(openPrice - ask > trailDist)
            {
               newSL = NormalizePrice(ask + trailDist);
               // Set initial SL when none exists, then trail downward by at least trailStep
               if(sl == 0 || newSL < sl - trailStep) trade.PositionModify(ticket, newSL, tp);
            }
         }
      }
   }
}

//+------------------------------------------------------------------+
//| Check if a proposed stop loss is valid for the position type     |
//+------------------------------------------------------------------+
bool IsSLValid(ENUM_POSITION_TYPE type, double sl)
{
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double stopsLevel = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_STOPS_LEVEL) * _Point;

   if(type == POSITION_TYPE_BUY)
   {
      if(sl >= ask) return false;               // SL must be below price for buy
      if(ask - sl < stopsLevel) return false;   // respect broker stops level
   }
   else
   {
      if(sl <= bid) return false;               // SL must be above price for sell
      if(sl - bid < stopsLevel) return false;   // respect broker stops level
   }
   return true;
}

//+------------------------------------------------------------------+
//| Calculate lot size by risk or fixed input                        |
//+------------------------------------------------------------------+
double CalculateLot()
{
   if(InpRiskPercent > 0 && InpStopLoss > 0)
   {
      double balance   = AccountInfoDouble(ACCOUNT_BALANCE);
      double riskMoney = balance * InpRiskPercent / 100.0;

      double tickValue = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE);
      double tickSize  = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
      if(tickValue <= 0 || tickSize <= 0) return InpFixedLot;

      // Money risk per lot = stopLossPoints * tickValue / tickSize
      double riskPerLot = InpStopLoss * _Point * tickValue / tickSize;
      if(riskPerLot <= 0) return InpFixedLot;

      double lot = riskMoney / riskPerLot;
      return lot;
   }
   return InpFixedLot;
}

//+------------------------------------------------------------------+
//| Normalize lot to symbol min/max/step                             |
//+------------------------------------------------------------------+
double NormalizeLot(double lot)
{
   double minLot = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
   double maxLot = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX);
   double step   = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);

   if(lot < minLot) lot = minLot;
   if(lot > maxLot) lot = maxLot;
   lot = MathFloor(lot / step) * step;
   if(lot < minLot) lot = minLot;
   return NormalizeDouble(lot, 2);
}

//+------------------------------------------------------------------+
//| Normalize price to symbol digits                                 |
//+------------------------------------------------------------------+
double NormalizePrice(double price)
{
   return NormalizeDouble(price, _Digits);
}

//+------------------------------------------------------------------+
//| Check whether current server time is inside allowed trading window|
//+------------------------------------------------------------------+
bool IsTradeTimeAllowed()
{
   if(!InpUseTimeFilter) return true;

   MqlDateTime dt;
   TimeToStruct(TimeCurrent(), dt);
   int hour = dt.hour;

   if(InpTradeStartHour <= InpTradeEndHour)
      return (hour >= InpTradeStartHour && hour <= InpTradeEndHour);
   else // overnight window, e.g. 22-06
      return (hour >= InpTradeStartHour || hour <= InpTradeEndHour);
}

//+------------------------------------------------------------------+
//| OnTrade transaction (optional logging)                           |
//+------------------------------------------------------------------+
void OnTradeTransaction(const MqlTradeTransaction& trans,
                        const MqlTradeRequest& request,
                        const MqlTradeResponse& response)
{
   if(trans.type == TRADE_TRANSACTION_ORDER_ADD &&
      trans.order == request.order &&
      trans.retcode == TRADE_RETCODE_DONE)
   {
      Print("XAUUSD_Scalper: Order placed. Ticket=", trans.order,
            " retcode=", trans.retcode);
   }
   else if(trans.type == TRADE_TRANSACTION_ORDER_ADD && trans.retcode != TRADE_RETCODE_DONE)
   {
      Print("XAUUSD_Scalper: Order failed. retcode=", trans.retcode,
            " description=", GetLastErrorDescription(trans.retcode));
   }
}

//+------------------------------------------------------------------+
//| Human-readable trade return codes                                |
//+------------------------------------------------------------------+
string GetLastErrorDescription(int code)
{
   switch(code)
   {
      case TRADE_RETCODE_DONE:            return("Request completed");
      case TRADE_RETCODE_INVALID:         return("Invalid request");
      case TRADE_RETCODE_INVALID_VOLUME:  return("Invalid volume");
      case TRADE_RETCODE_INVALID_PRICE:   return("Invalid price");
      case TRADE_RETCODE_INVALID_STOPS:   return("Invalid stops");
      case TRADE_RETCODE_TRADE_DISABLED:  return("Trading disabled");
      case TRADE_RETCODE_NO_MONEY:        return("Not enough money");
      case TRADE_RETCODE_PRICE_CHANGED:   return("Price changed");
      case TRADE_RETCODE_PRICE_OFF:       return("No quotes");
      case TRADE_RETCODE_REQUOTE:         return("Requote");
      case TRADE_RETCODE_ORDER_LOCKED:    return("Order locked");
      case TRADE_RETCODE_LONG_POSITIONS_ONLY_ALLOWED: return("Long positions only");
      case TRADE_RETCODE_TOO_MANY_REQUESTS: return("Too many requests");
      case TRADE_RETCODE_TRADE_BUSY:      return("Trade server busy");
      default:                            return("Unknown error");
   }
}
//+------------------------------------------------------------------+
